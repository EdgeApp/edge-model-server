import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

import { asServerConfig, type ServerConfig } from '../src/config.js'
import { buildSignedRequestText, hmacSha256 } from '../src/hmacAuth.js'
import { makeServer, type ServerOptions } from '../src/server.js'

export const SECRET_HEX = '00112233445566778899aabbccddeeff'
export const SECRET = Buffer.from(SECRET_HEX, 'hex')
export const NOW = 1_800_000_000_000

/** One request a stub received. */
export interface Seen {
  method: string
  url: string
  headers: IncomingMessage['headers']
  body: string
  bytes: Buffer
  /** Whether the connection closed before the stub finished its answer. */
  cancelled: boolean
}

export interface Stub {
  url: string
  seen: Seen[]
  stop: () => Promise<void>
}

/** A local HTTP server that records each request and answers with `answer`. */
export async function startStub(answer: (request: Seen, res: ServerResponse) => void): Promise<Stub> {
  const seen: Seen[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk as Buffer))
    req.on('end', () => {
      const bytes = Buffer.concat(chunks)
      const request: Seen = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: bytes.toString('utf8'), bytes, cancelled: false }
      seen.push(request)
      res.on('close', () => {
        request.cancelled = !res.writableFinished
      })
      answer(request, res)
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    stop: async () => {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    }
  }
}

export function answerJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers })
  res.end(JSON.stringify(body))
}

/** The streamed answers whose first event is out and whose rest `readPieces` has yet to ask for. */
const held: Array<() => void> = []

/** Sends one server-sent event, and the rest once `readPieces` has that one. */
export function answerStream(res: ServerResponse, headers: Record<string, string> = {}): void {
  res.writeHead(200, { 'content-type': 'text/event-stream', ...headers })
  res.write('data: {"n":1}\n\n')
  held.push(() => {
    res.write('data: {"n":2}\n\n')
    res.end('data: [DONE]\n\n')
  })
}

/** Reads an answer piece by piece. A stream from `answerStream` ends only if its first event arrives while the rest is held. */
export async function readPieces(res: Response): Promise<string[]> {
  const pieces: string[] = []
  for await (const piece of res.body!) {
    pieces.push(new TextDecoder().decode(piece))
    for (const finish of held.splice(0)) finish()
  }
  return pieces
}

/** Starts a streamed answer and never finishes it. */
export function answerAndHang(res: ServerResponse): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.write('data: {"n":1}\n\n')
}

/** A stand-in for Venice, answering by path. */
export function answerAsVenice(request: Seen, res: ServerResponse): void {
  if (request.url.startsWith('/api/v1/chat/completions') && request.body.includes('"stream":true')) answerStream(res, { 'x-request-id': 'r1', 'x-unheard-of': 'u1' })
  else if (request.url.startsWith('/api/v1/hang')) answerAndHang(res)
  else if (request.url.startsWith('/api/v1/missing')) answerJson(res, 404, { error: 'no such thing' })
  else answerJson(res, 200, { ok: true })
}

/** A config file's contents, before cleaning. */
export function rawConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    veniceApiKey: 'VENICE-SERVER-KEY',
    apiKeys: {
      eddy: { key: 'eddyKey', secret: SECRET_HEX },
      old: { key: 'oldKey', secret: SECRET_HEX, enabled: false }
    },
    ...overrides
  }
}

export function makeConfig(overrides: Record<string, unknown> = {}): ServerConfig {
  return asServerConfig(rawConfig(overrides))
}

export interface App {
  origin: string
  lines: string[]
  stop: () => Promise<void>
}

/** Starts the app on a free port, with the clock at `NOW` and its log kept in `lines`. */
export async function startApp(config: ServerConfig, options: ServerOptions = {}): Promise<App> {
  const lines: string[] = []
  const server = makeServer(config, { now: () => NOW, log: line => lines.push(line), ...options }).listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    lines,
    stop: async () => {
      const closed = new Promise(resolve => server.close(resolve))
      server.closeAllConnections()
      await closed
    }
  }
}

/** The headers that sign a request at the test clock. */
export function sign(method: string, pathAndQuery: string, body: string, key = 'eddyKey', secret: Uint8Array = SECRET, timestamp = String(NOW / 1000)) {
  const signature = hmacSha256(buildSignedRequestText(method, pathAndQuery, body, timestamp), secret).toString('base64')
  return { authorization: `HMAC ${key} ${signature}`, 'x-timestamp': timestamp }
}

export const ZERO_G_KEY = 'ZEROG-SERVER-KEY'

export const PLACEHOLDER_TOOL = { type: 'function', function: { name: '_' } }

/** A well-formed `_e2ee` envelope; its values are made up. */
export const ENVELOPE = {
  v: 1,
  kem_id: '0x0020',
  key_id: 'AAECAwQFBgc',
  signer_addr: '0x00000000000000000000000000000000000000aa',
  client_eph_pub: 'Y2xpZW50LWVwaGVtZXJhbA',
  enc: 'ZW5jYXBzdWxhdGVk',
  sealed_fields: ['messages', 'tools', 'tool_choice', '_bind'],
  unbound_fields: ['model'],
  ciphertext: 'c2VhbGVk-_c2VhbGVk'
}

export function sealedChat(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { model: 'glm-5.3', _e2ee: ENVELOPE, ...overrides }
}

/** Headers a caller or the proxy in front of the server may add, none of which 0G may see. */
export const PRIVATE_HEADERS = {
  'x-forwarded-for': '203.0.113.7',
  forwarded: 'for=203.0.113.7',
  'x-real-ip': '203.0.113.7',
  'cf-connecting-ip': '203.0.113.7',
  cookie: 'session=1',
  'user-agent': 'caller/1.0',
  'x-0g-client-ip': '203.0.113.7'
}

/** A stand-in for 0G's router, answering by path. */
export function answerAsRouter(request: Seen, res: ServerResponse): void {
  const path = request.url.split('?')[0]
  if (path === '/v1/chat/completions') {
    const headers = { 'zg-res-key': 'res-1', 'x-request-id': 'req-1', 'set-cookie': 'a=1', 'x-ratelimit-remaining': '9' }
    if (JSON.parse(request.body).stream === true) answerStream(res, headers)
    else answerJson(res, 200, { _e2ee: { ciphertext: 'cmVwbHk' }, usage: { total_tokens: 3 } }, headers)
  } else if (path === '/v1/routing/preview') answerJson(res, 200, { providers: [] })
  else if (path === '/v1/models') answerJson(res, 200, { data: [{ id: 'glm-5.3' }] }, { 'x-ratelimit-remaining': '9' })
  else if (path === '/v1/providers') answerJson(res, 200, { providers: ['p'] })
  else answerJson(res, 404, { error: 'the stub router has no such path' })
}

/** A `getService` reply as the chain encodes it, holding what the server reads. */
export function encodeService(address: string, url: string, acknowledged = 1): string {
  const text = Buffer.from(url)
  const word = (value: number | string): string => BigInt(value).toString(16).padStart(64, '0')
  const struct = [address, 0, 11 * 32, 0, 0, 0, 0, 0, 0, '0xaa', acknowledged, text.length]
  return `0x${[32, ...struct].map(word).join('')}${text.toString('hex').padEnd(Math.ceil(text.length / 32) * 64, '0')}`
}

/** The JSON-RPC answer for an address: its service, or `execution reverted` when `services` has none. */
export function answerFromChain(services: Record<string, string>, body: string): unknown {
  const { method, params } = JSON.parse(body)
  const [{ data }, block] = params
  if (method !== 'eth_call' || block !== 'latest' || !data.startsWith('0x15a52302')) throw new Error(`unexpected chain call: ${body}`)
  const result = services[`0x${data.slice(-40)}`]
  return { jsonrpc: '2.0', id: 1, ...(result == null ? { error: { code: 3, message: 'execution reverted' } } : { result }) }
}
