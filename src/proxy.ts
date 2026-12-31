import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'

import type { Request, Response } from 'express'

import type { ServerConfig } from './config.js'
import { errorWord } from './errorWord.js'

/**
 * The caller's headers that Venice receives: what a body is, how a chat is
 * encrypted, and Venice's own options. Payment and sign-in headers are left
 * out, as the server's key says whose account a request is on.
 */
const FORWARDED = [
  'accept',
  'content-type',
  'idempotency-key',
  'x-encrypt-all-fields',
  // Venice also takes an encrypted chat's headers under these four names.
  'x-client-pub-key',
  'x-encryption-version',
  'x-model-pub-key',
  'x-signing-algo',
  'x-venice-model-id',
  'x-venice-responses-mode',
  'x-venice-tee-client-pub-key',
  'x-venice-tee-e2ee-version',
  'x-venice-tee-model-pub-key',
  'x-venice-tee-signing-algo',
  'x-venice-unknown-parameters'
]
/** Venice's headers the caller does not receive: those of one connection, and those fetch made untrue by decoding the body. */
const NOT_RETURNED = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-encoding',
  'content-length'
])

export type Fetch = typeof fetch

/** The caller's headers that Venice needs, with the server's Venice key. */
export function upstreamHeaders(req: Request, veniceApiKey: string): Headers {
  const headers = new Headers()
  for (const name of FORWARDED) {
    const value = req.get(name)
    if (value != null) headers.set(name, value)
  }
  headers.set('authorization', `Bearer ${veniceApiKey}`)
  return headers
}

/**
 * The Venice URL for a caller's request target: `/api/v1/venice/<path>` is
 * Venice's `/api/v1/<path>`, query kept. Undefined for any other target, and
 * for one that would leave Venice's `/api/v1`: the server's key goes nowhere else.
 */
export function veniceUrl(veniceBaseUrl: string, originalUrl: string): string | undefined {
  const rest = /^\/api\/v1\/venice((?:[/?].*)?)$/i.exec(originalUrl)?.[1]
  if (rest == null) return undefined
  const root = `${veniceBaseUrl}/api/v1`
  const path = `${new URL(`${root}${rest}`).pathname}/`.toLowerCase()
  if (!path.startsWith(`${new URL(root).pathname}/`.toLowerCase()) || /(?:\/|%2f|\\|%5c)(?:\.|%2e){2}(?:\/|%2f|\\|%5c)/.test(path)) return undefined
  return `${root}${rest}`
}

/** A signal that cancels the upstream request when the caller leaves before the answer is finished. */
export function abortOnClose(res: Response): AbortSignal {
  const abort = new AbortController()
  res.on('close', () => {
    if (!res.writableFinished) abort.abort()
  })
  return abort.signal
}

/**
 * Sends an upstream answer's body to the caller as each piece arrives, so
 * server-sent events stream through. `signal` is the caller's, by which an
 * upstream that broke off is told, and logged, from a caller that left.
 */
export async function streamBody(provider: string, upstream: globalThis.Response, res: Response, signal: AbortSignal): Promise<void> {
  if (upstream.body == null) {
    res.end()
    return
  }
  res.flushHeaders()
  const body = Readable.fromWeb(upstream.body as WebReadableStream<Uint8Array>)
  body.on('error', error => {
    if (!signal.aborted) console.error(`${provider} broke off mid-answer: ${errorWord(error)}`)
  })
  try {
    await pipeline(body, res)
  } catch {
    if (!res.destroyed) res.destroy()
  }
}

/**
 * Sends an authenticated request on to Venice and streams the answer back:
 * same method, path, query and body, the headers Venice needs, and the server's
 * Venice key. A caller that goes away cancels the request to Venice.
 */
export function proxyToVenice(config: ServerConfig, fetchImpl: Fetch = fetch) {
  return async (req: Request, res: Response): Promise<void> => {
    const url = veniceUrl(config.veniceBaseUrl, req.originalUrl)
    if (url == null) {
      res.status(404).json({ error: 'Not found' })
      return
    }
    const signal = abortOnClose(res)
    const body = Buffer.isBuffer(req.body) && req.body.length > 0 ? new Uint8Array(req.body) : undefined
    let upstream: globalThis.Response
    try {
      upstream = await fetchImpl(url, {
        method: req.method,
        headers: upstreamHeaders(req, config.veniceApiKey),
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
        redirect: 'manual',
        signal
      })
    } catch (error: unknown) {
      if (signal.aborted) return
      console.error(`venice unreachable: ${errorWord(error)}`)
      res.status(502).json({ error: 'Venice did not answer' })
      return
    }

    res.status(upstream.status)
    upstream.headers.forEach((value, name) => {
      if (!NOT_RETURNED.has(name.toLowerCase())) res.setHeader(name, value)
    })
    await streamBody('venice', upstream, res, signal)
  }
}
