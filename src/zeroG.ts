import { Router, type ErrorRequestHandler, type Request, type Response } from 'express'

import type { ServerConfig } from './config.js'
import { Enclaves, type EnclaveOptions } from './enclaves.js'
import { errorWord } from './errorWord.js'
import { abortOnClose, streamBody, type Fetch } from './proxy.js'
import { checkSealedChat, readPreview } from './sealedChat.js'
import { SharedCalls } from './sharedCalls.js'
import { ZeroGError } from './zeroGError.js'

/** The caller's headers the router receives. Others in the `x-0g-` namespace carry a client's IP address. */
const FORWARDED = ['content-type', 'accept', 'x-0g-provider-address', 'x-0g-provider-identity', 'x-0g-provider-trust-mode']
/** The router's headers the caller receives. Its rate-limit headers describe the server's own account. */
const RETURNED = new Set(['content-type', 'cache-control', 'retry-after', 'x-request-id', 'zg-res-key'])

const LIST_TIMEOUT_MS = 15_000
const LIST_KEPT_MS = 60_000
/** Long enough that callers who ask again do not use up the rate allowance chats share. */
const LIST_REFUSAL_KEPT_MS = 10_000

interface RouterRequest {
  method: 'GET' | 'POST'
  headers: Record<string, string>
  body?: Uint8Array<ArrayBuffer> | string
  signal: AbortSignal
}

/** Whether a request never reached 0G. Any other failure may have come after 0G took it, and may cost the caller. */
function failedToConnect(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (error.cause instanceof Error) return failedToConnect(error.cause)
  if (error instanceof AggregateError) return error.errors.every(failedToConnect)
  const { syscall } = error as { syscall?: unknown }
  return syscall === 'connect' || syscall === 'getaddrinfo' || /^(?:UND_ERR_CONNECT_TIMEOUT|ERR_TLS_.*|ERR_SSL_.*|.*CERT.*|.*SIGNATURE.*)$/.test(errorWord(error))
}

function routerFailure(error: unknown): ZeroGError {
  const word = errorWord(error)
  if (word === 'UND_ERR_HEADERS_TIMEOUT' || word === 'TimeoutError') return new ZeroGError('router_timeout', { cause: error })
  return new ZeroGError(failedToConnect(error) ? 'router_unreachable' : 'router_broke_off', { cause: error })
}

/** Sends one request to 0G's router with the server's key, which goes nowhere else. */
function sendToRouter(config: ServerConfig, fetchImpl: Fetch) {
  return async (path: string, request: RouterRequest): Promise<globalThis.Response> => {
    const upstream = await fetchImpl(`${config.zeroGBaseUrl}${path}`, {
      ...request,
      // Uncompressed, so that no piece of a stream waits for the next.
      headers: { ...request.headers, 'accept-encoding': 'identity', authorization: `Bearer ${config.zeroGApiKey}` },
      redirect: 'manual'
    }).catch((error: unknown) => {
      throw routerFailure(error)
    })
    const refused = upstream.status === 401
    if (refused || (upstream.status >= 300 && upstream.status < 400)) {
      await upstream.body?.cancel().catch(() => {})
      throw new ZeroGError(refused ? 'router_refused_key' : 'router_unreachable')
    }
    return upstream
  }
}

function forwardedHeaders(req: Request): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const name of FORWARDED) {
    const value = req.get(name)
    if (value != null) headers[name] = value
  }
  return headers
}

function returnedHeaders(upstream: globalThis.Response): Headers {
  return new Headers([...upstream.headers].filter(([name]) => RETURNED.has(name)))
}

function bodyOf(req: Request): Uint8Array<ArrayBuffer> {
  return Buffer.isBuffer(req.body) ? new Uint8Array(req.body) : new Uint8Array()
}

/**
 * 0G's API under `/api/v1/0g`: chats sealed end to end, the content-free
 * routing preview, the model and provider lists, and the enclaves' proofs.
 * Every router URL is a constant, so the server's key reaches no other path.
 */
export function zeroGRoutes(config: ServerConfig, options: EnclaveOptions = {}): Router {
  const router = Router()
  if (config.zeroGApiKey == null) {
    router.use(() => {
      throw new ZeroGError('zero_g_off')
    })
    return router
  }

  const send = sendToRouter(config, options.fetch ?? fetch)

  /** Sends a caller's request on and streams the answer back. */
  const relay = async (req: Request, res: Response, path: string, body: Uint8Array<ArrayBuffer> | string, headers: Record<string, string>): Promise<void> => {
    const signal = abortOnClose(res)
    const upstream = await send(path, {
      method: 'POST',
      headers: { ...forwardedHeaders(req), ...headers },
      body,
      signal
    })
    res.status(upstream.status).setHeaders(returnedHeaders(upstream))
    await streamBody('0g', upstream, res, signal)
  }

  router.post('/chat/completions', async (req, res) => {
    const body = bodyOf(req)
    if (!checkSealedChat(body)) throw new ZeroGError('not_sealed')
    // Only the enclave a chat is sealed to can open it, so the router must not try another.
    await relay(req, res, '/v1/chat/completions', body, { 'x-0g-provider-allow-fallbacks': 'false' })
  })

  router.post('/routing/preview', async (req, res) => {
    const preview = readPreview(bodyOf(req))
    if (preview == null) throw new ZeroGError('invalid_preview')
    await relay(req, res, '/v1/routing/preview', JSON.stringify(preview), { 'content-type': 'application/json' })
  })

  const lists = new SharedCalls<{ status: number; headers: Headers; body: Buffer } | ZeroGError>({
    keep: ({ status }) => ({ ms: status === 200 ? LIST_KEPT_MS : LIST_REFUSAL_KEPT_MS }),
    now: options.now
  })
  /** A list is the same for every caller, so nothing of a caller's request goes into the call. */
  const fetchList = async (path: string): Promise<{ status: number; headers: Headers; body: Buffer }> => {
    const upstream = await send(path, { method: 'GET', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(LIST_TIMEOUT_MS) })
    const bytes = await upstream.arrayBuffer().catch((error: unknown) => {
      throw routerFailure(error)
    })
    return { status: upstream.status, headers: returnedHeaders(upstream), body: Buffer.from(bytes) }
  }
  const list = (path: string) => async (_req: Request, res: Response): Promise<void> => {
    // A failure is a result here, so that it is kept like a refusal.
    const answer = await lists.get(path, async () =>
      await fetchList(path).catch((error: unknown) => {
        if (error instanceof ZeroGError) return error
        throw error
      })
    )
    if (answer instanceof ZeroGError) throw answer
    res.status(answer.status).setHeaders(answer.headers).end(answer.body)
  }
  router.get('/models', list('/v1/models'))
  router.get('/providers', list('/v1/providers?service_type=chatbot'))

  const enclaves = new Enclaves(config, options)
  const addressOf = (req: Request<{ address: string }>): string => {
    if (!/^0x[0-9a-fA-F]{40}$/.test(req.params.address)) throw new ZeroGError('invalid_enclave')
    return req.params.address.toLowerCase()
  }
  const answerProof = (res: Response, body: Buffer): void => {
    res.setHeader('content-type', 'application/json')
    res.setHeader('x-content-type-options', 'nosniff')
    res.end(body)
  }
  router.get('/enclaves/:address/quote', async (req, res) => {
    const { body, signature } = await enclaves.quote(addressOf(req), abortOnClose(res))
    if (signature != null) res.setHeader('zg-quote-signature', signature)
    answerProof(res, body)
  })
  router.get('/enclaves/:address/proxy/signature/:id', async (req, res) => {
    const address = addressOf(req)
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(req.params.id)) throw new ZeroGError('invalid_signature_id')
    answerProof(res, await enclaves.signature(address, req.params.id, abortOnClose(res)))
  })

  router.use(() => {
    throw new ZeroGError('not_found')
  })
  return router
}

/** An error the body reader or the path parser raised, by its HTTP status; anything else is the server's own fault. */
function asZeroGError(error: unknown): ZeroGError {
  if (error instanceof ZeroGError) return error
  const { status } = error as { status?: unknown }
  if (status === 413) return new ZeroGError('body_too_large')
  if (status === 415) return new ZeroGError('invalid_request', { status })
  if (typeof status === 'number' && status >= 400 && status < 500) return new ZeroGError('invalid_request')
  return new ZeroGError('internal', { cause: error })
}

/** Answers every error raised under `/api/v1/0g` in 0G's shape, and logs the server's and 0G's failures by code alone. */
export const zeroGErrors: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
  // The caller left, or the answer had begun.
  if (res.destroyed) return
  if (res.headersSent) {
    res.destroy()
    return
  }
  const answer = asZeroGError(error)
  if (answer.status >= 500) console.error(`0g ${answer.code}${answer.cause == null ? '' : `: ${errorWord(answer.cause)}`}`)
  res.status(answer.status).json(answer)
}
