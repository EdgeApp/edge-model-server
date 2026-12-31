import { request as httpRequest, type IncomingMessage } from 'node:http'

import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'

import {
  answerAndHang,
  answerAsRouter,
  answerAsVenice,
  answerJson,
  makeConfig,
  NOW,
  PLACEHOLDER_TOOL,
  PRIVATE_HEADERS,
  sealedChat,
  sign,
  startApp,
  startStub,
  ZERO_G_KEY,
  type App,
  type Stub
} from './helpers.js'

const CHAT = '/api/v1/0g/chat/completions'
const PREVIEW = '/api/v1/0g/routing/preview'
const MARKER = 'MARKER-my-private-prompt'

let venice: Stub
let router: Stub
let answer: Parameters<typeof startStub>[0]
let printed: string[]
/** Everything callers got back and the server printed in one test. */
let shown: string[]
const apps: App[] = []

beforeAll(async () => {
  venice = await startStub(answerAsVenice)
  router = await startStub((request, res) => answer(request, res))
})
afterAll(async () => {
  await Promise.all([venice.stop(), router.stop()])
})

beforeEach(() => {
  answer = answerAsRouter
  venice.seen.length = 0
  router.seen.length = 0
  printed = []
  shown = []
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation((...parts) => void printed.push(parts.join(' ')))
})
afterEach(async () => {
  vi.restoreAllMocks()
  for (const app of apps.splice(0)) {
    shown.push(...app.lines)
    await app.stop()
  }
  // Whatever happened, the server's key went to the router alone.
  expect([...shown, ...printed].join('\n')).not.toContain(ZERO_G_KEY)
})

async function start(overrides: Record<string, unknown> = {}, options: Parameters<typeof startApp>[1] = {}): Promise<App> {
  const app = await startApp(makeConfig({ veniceBaseUrl: venice.url, zeroGApiKey: ZERO_G_KEY, zeroGBaseUrl: router.url, ...overrides }), options)
  apps.push(app)
  return app
}

interface Sent {
  body?: string
  headers?: Record<string, string>
  signal?: AbortSignal
}

async function send(app: App, method: string, path: string, { body, headers, signal }: Sent = {}): Promise<Response> {
  return await fetch(`${app.origin}${path}`, { method, body, signal, headers: { ...headers, ...sign(method, path, body ?? '') } })
}

/** Sends a request and reads the whole answer. */
async function call(app: App, method: string, path: string, sent?: Sent) {
  const res = await send(app, method, path, sent)
  const text = await res.text()
  shown.push(text, JSON.stringify([...res.headers]))
  return { status: res.status, headers: res.headers, text, json: () => JSON.parse(text) }
}

const errorOf = (code: string) => ({ error: { message: expect.any(String), type: expect.any(String), code } })
const sealed = JSON.stringify(sealedChat())

it('sends a sealed chat on byte for byte, with its own key and no fallback', async () => {
  const app = await start()
  const body = JSON.stringify(sealedChat({ stream: false, temperature: 1 }))
    .replace('{', '{ \n ')
    .replace('"temperature":1', '"temperature" : 1.0')
    .replace('glm-5.3', '\\u0067lm-5.3')
  const res = await call(app, 'POST', CHAT, {
    body,
    headers: {
      ...PRIVATE_HEADERS,
      'content-type': 'application/json',
      accept: 'application/json',
      'accept-encoding': 'gzip',
      'x-0g-provider-address': '0xabc',
      'x-0g-provider-identity': 'id-1',
      'x-0g-provider-trust-mode': 'tee',
      'x-0g-provider-allow-fallbacks': 'true',
      'x-0g-allow-fallbacks': 'true'
    }
  })
  expect([res.status, res.json()]).toEqual([200, { _e2ee: { ciphertext: 'cmVwbHk' }, usage: { total_tokens: 3 } }])

  const [seen] = router.seen
  expect([seen?.method, seen?.url, seen?.body]).toEqual(['POST', '/v1/chat/completions', body])
  expect(seen?.headers).toMatchObject({
    authorization: `Bearer ${ZERO_G_KEY}`,
    'content-type': 'application/json',
    accept: 'application/json',
    'accept-encoding': 'identity',
    'x-0g-provider-address': '0xabc',
    'x-0g-provider-identity': 'id-1',
    'x-0g-provider-trust-mode': 'tee',
    'x-0g-provider-allow-fallbacks': 'false'
  })
  expect(JSON.stringify(seen?.headers)).not.toContain('203.0.113.7')
  for (const name of ['forwarded', 'cookie', 'x-0g-client-ip', 'x-0g-allow-fallbacks', 'x-timestamp']) expect(seen?.headers).not.toHaveProperty(name)
  expect(seen?.headers['user-agent']).not.toBe('caller/1.0')
  expect(app.lines.at(-1)).toMatch(/^POST \/api\/v1\/0g\/chat\/completions 200 \d+ms eddy$/)
})

it('streams a sealed reply as it arrives, returning only the listed headers', async () => {
  const app = await start()
  let finish = (): void => {}
  answer = (_request, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'zg-res-key': 'res-1', 'x-request-id': 'req-1', 'set-cookie': 'a=1', 'x-ratelimit-remaining': '9' })
    res.write('data: 1\n\n')
    finish = () => res.end('data: [DONE]\n\n')
  }
  const res = await send(app, 'POST', CHAT, { body: JSON.stringify(sealedChat({ stream: true })) })
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
  // The first piece is here while 0G still holds back the rest.
  expect((await reader.read()).value).toBe('data: 1\n\n')
  finish()
  expect((await reader.read()).value).toBe('data: [DONE]\n\n')
  expect((await reader.read()).done).toBe(true)
  expect(['content-type', 'cache-control', 'zg-res-key', 'x-request-id'].map(name => res.headers.get(name))).toEqual(['text/event-stream', 'no-cache', 'res-1', 'req-1'])
  expect([res.headers.get('set-cookie'), res.headers.get('x-ratelimit-remaining')]).toEqual([null, null])
})

it("passes the router's refusals through", async () => {
  const app = await start()
  for (const [status, code] of [
    [409, 'e2ee_key_mismatch'],
    [429, 'model_overloaded']
  ] as const) {
    const refusal = { error: { message: 'm', type: 't', code } }
    answer = (_request, res) => answerJson(res, status, refusal, { 'retry-after': '3' })
    const res = await call(app, 'POST', CHAT, { body: sealed })
    expect([res.status, res.json(), res.headers.get('retry-after')]).toEqual([status, refusal, '3'])
  }
})

it('answers its own error for a refused key, a redirect and a router that is down', async () => {
  const app = await start()
  answer = (_request, res) => answerJson(res, 401, { error: MARKER })
  const refused = await call(app, 'POST', CHAT, { body: sealed })
  expect([refused.status, refused.json()]).toEqual([502, errorOf('router_refused_key')])

  answer = (_request, res) => answerJson(res, 307, { error: MARKER }, { location: `${venice.url}/stolen` })
  const redirected = await call(app, 'POST', CHAT, { body: sealed })
  expect([redirected.status, redirected.json()]).toEqual([502, errorOf('router_unreachable')])
  expect(venice.seen).toEqual([])

  const gone = await startStub(answerAsRouter)
  await gone.stop()
  const down = await call(await start({ zeroGBaseUrl: gone.url }), 'POST', CHAT, { body: sealed })
  expect([down.status, down.json()]).toEqual([502, errorOf('router_unreachable')])
  expect([...shown, ...printed].join('\n')).not.toContain(MARKER)
  expect(printed).toEqual(['0g router_refused_key', '0g router_unreachable', '0g router_unreachable: ECONNREFUSED'])
})

it('keeps a list that failed for 10 s too', async () => {
  let now = NOW
  const app = await start({}, { now: () => now })
  answer = (_request, res) => answerJson(res, 401, {})
  for (let i = 0; i < 3; i++) {
    const res = await call(app, 'GET', '/api/v1/0g/models')
    expect([res.status, res.json()]).toEqual([502, errorOf('router_refused_key')])
  }
  expect(router.seen.length).toBe(1)
  now += 10_000
  answer = answerAsRouter
  expect((await call(app, 'GET', '/api/v1/0g/models')).status).toBe(200)
})

it.each([
  ['router_unreachable', { code: 'ECONNREFUSED', syscall: 'connect' }],
  ['router_unreachable', { code: 'ENOTFOUND', syscall: 'getaddrinfo' }],
  ['router_unreachable', { code: 'ETIMEDOUT', syscall: 'connect' }],
  ['router_unreachable', { code: 'UND_ERR_CONNECT_TIMEOUT' }],
  ['router_unreachable', { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }],
  ['router_unreachable', { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' }],
  ['router_unreachable', { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }],
  ['router_broke_off', { code: 'ETIMEDOUT', syscall: 'read' }],
  ['router_broke_off', { code: 'EHOSTUNREACH', syscall: 'read' }],
  ['router_broke_off', { code: 'UND_ERR_SOCKET' }],
  ['router_broke_off', { code: 'SOMETHING_NEW' }]
])('answers %s for %o', async (code, fields) => {
  const failing: typeof fetch = async () => {
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('x'), fields) })
  }
  const res = await call(await start({}, { fetch: failing }), 'POST', CHAT, { body: sealed })
  expect([res.status, res.json()]).toEqual([502, errorOf(code)])
})

it('says a chat may be charged when the router took it and broke off', async () => {
  const app = await start()
  answer = (_request, res) => res.destroy()
  const res = await call(app, 'POST', CHAT, { body: sealed })
  expect([res.status, res.json()]).toEqual([502, errorOf('router_broke_off')])
  expect(res.json().error.message).toContain('charged')
  expect(printed).toEqual([expect.stringMatching(/^0g router_broke_off: (UND_ERR_SOCKET|ECONNRESET)$/)])
})

it('logs a reply the router broke off in the middle', async () => {
  const app = await start()
  answer = (_request, res) => void res.writeHead(200).write('data: 1\n\n', () => res.destroy())
  await expect((await send(app, 'POST', CHAT, { body: sealed })).text()).rejects.toThrow()
  await vi.waitFor(() => expect(printed).toEqual([expect.stringMatching(/^0g broke off mid-answer: [A-Z_]+$/)]))
})

it('reports a refused key even when the refusal breaks off', async () => {
  const body = new ReadableStream({ start: controller => controller.error(new Error('cut')) })
  const res = await call(await start({}, { fetch: async () => new Response(body, { status: 401 }) }), 'POST', CHAT, { body: sealed })
  expect([res.status, res.json()]).toEqual([502, errorOf('router_refused_key')])
})

it('refuses a chat that is not sealed and a bad preview, and shows nothing of either', async () => {
  const app = await start()
  const bodies = [
    JSON.stringify({ model: 'glm-5.3', messages: [{ role: 'user', content: MARKER }] }),
    JSON.stringify(sealedChat({ messages: [{ role: 'user', content: MARKER }] })),
    `{"messages": ${MARKER}`
  ]
  for (const body of bodies) {
    const chat = await call(app, 'POST', CHAT, { body })
    expect([chat.status, chat.json()]).toEqual([400, errorOf('not_sealed')])
    const preview = await call(app, 'POST', PREVIEW, { body })
    expect([preview.status, preview.json()]).toEqual([400, errorOf('invalid_preview')])
  }
  expect((await call(app, 'POST', CHAT)).status).toBe(400)
  expect(router.seen).toEqual([])
  expect([...shown, ...app.lines, ...printed].join('\n')).not.toContain(MARKER)
})

it('sends a preview it built itself', async () => {
  const app = await start()
  const res = await call(app, 'POST', PREVIEW, {
    body: `{ "tool_choice":"auto", "tools":[${JSON.stringify(PLACEHOLDER_TOOL)}], "model":"glm-5.3" }`,
    headers: { ...PRIVATE_HEADERS, 'content-type': 'text/plain' }
  })
  expect([res.status, res.json()]).toEqual([200, { providers: [] }])
  const [seen] = router.seen
  expect([seen?.url, seen?.body]).toEqual([
    '/v1/routing/preview',
    '{"model":"glm-5.3","service_type":"chatbot","api_format":"openai","tools":[{"type":"function","function":{"name":"_"}}],"tool_choice":"auto"}'
  ])
  expect(seen?.headers['content-type']).toBe('application/json')
  expect(JSON.stringify(seen?.headers)).not.toContain('203.0.113.7')
})

it('asks the router for each list once a minute, whoever asks and however', async () => {
  let now = NOW
  const app = await start({}, { now: () => now })
  const lists = {
    '/api/v1/0g/models?limit=1': ['/v1/models', { data: [{ id: 'glm-5.3' }] }],
    '/api/v1/0g/providers?service_type=all': ['/v1/providers?service_type=chatbot', { providers: ['p'] }]
  } as const
  for (const [path, [upstream, body]] of Object.entries(lists)) {
    router.seen.length = 0
    const headers = { ...PRIVATE_HEADERS, accept: 'text/html', 'x-0g-provider-address': '0xabc' }
    const many = await Promise.all(Array.from({ length: 50 }, async () => await call(app, 'GET', path, { headers })))
    for (const res of many) expect([res.status, res.headers.get('content-type'), res.json()]).toEqual([200, 'application/json', body])
    expect(many[0]?.headers.get('x-ratelimit-remaining')).toBeNull()

    now += 59_999
    await call(app, 'GET', path)
    expect(router.seen.map(({ method, url }) => [method, url])).toEqual([['GET', upstream]])
    expect(router.seen[0]?.headers).toMatchObject({ accept: 'application/json', authorization: `Bearer ${ZERO_G_KEY}` })
    expect(JSON.stringify(router.seen[0]?.headers)).not.toMatch(/203\.0\.113\.7|0xabc|caller|session/)

    now += 1
    await call(app, 'GET', path)
    expect(router.seen.length).toBe(2)
  }
})

it('asks for a refused list again after 10 s', async () => {
  let now = NOW
  const app = await start({}, { now: () => now })
  answer = (_request, res) => answerJson(res, 429, { error: 'slow down' }, { 'retry-after': '3' })
  const refused = await call(app, 'GET', '/api/v1/0g/models')
  expect([refused.status, refused.headers.get('retry-after')]).toEqual([429, '3'])
  answer = answerAsRouter
  now += 9_999
  expect((await call(app, 'GET', '/api/v1/0g/models')).status).toBe(429)
  expect(router.seen.length).toBe(1)
  now += 1
  expect((await call(app, 'GET', '/api/v1/0g/models')).status).toBe(200)
})

it('answers 404 for every other path and method, and sends nothing anywhere', async () => {
  const app = await start()
  const cases = [
    ['GET', '/api/v1/0g'],
    ['GET', '/api/v1/0g/account'],
    ['GET', '/api/v1/0G/account'],
    ['POST', `${CHAT}/x`],
    ['GET', CHAT],
    ['OPTIONS', CHAT],
    ['DELETE', '/api/v1/0g/models']
  ] as const
  for (const [method, path] of cases) {
    const res = await call(app, method, path)
    expect([method, path, res.status, res.json()]).toEqual([method, path, 404, errorOf('not_found')])
  }
  // Spellings the router does not match name no provider at all.
  for (const path of ['/api/v1/0gfoo', '/api/v1//0g/chat/completions', '/api/v1/0g%2Fchat/completions', '/api/v1/%30G/chat/completions', '/api/v1/x/../0g/models', '/api/v1/venice/../0g/models']) {
    const res = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = httpRequest({ port: new URL(app.origin).port, host: '127.0.0.1', path, method: 'POST', headers: sign('POST', path, sealed) }, resolve)
      req.on('error', reject).end(sealed)
    })
    res.resume()
    expect([path, res.statusCode]).toEqual([path, 404])
  }
  expect([router.seen, venice.seen]).toEqual([[], []])
})

it('serves HEAD as its GET, without the body', async () => {
  const res = await call(await start(), 'HEAD', '/api/v1/0g/models')
  expect([res.status, res.headers.get('content-type'), res.text]).toEqual([200, 'application/json', ''])
  expect(router.seen.map(({ method, url }) => [method, url])).toEqual([['GET', '/v1/models']])
})

it('is off without a key, while Venice works, and needs a signature either way', async () => {
  const off = await start({ zeroGApiKey: '' })
  for (const [method, path] of [['POST', CHAT], ['POST', PREVIEW], ['GET', '/api/v1/0g/models'], ['GET', '/api/v1/0g/providers'], ['GET', '/api/v1/0g/x']] as const) {
    const res = await call(off, method, path, method === 'POST' ? { body: sealed } : {})
    expect([res.status, res.json()]).toEqual([503, errorOf('zero_g_off')])
  }
  expect((await call(off, 'GET', '/api/v1/venice/models')).status).toBe(200)
  for (const app of [off, await start()]) {
    const res = await fetch(`${app.origin}/api/v1/0g/models`)
    expect([res.status, await res.json()]).toEqual([401, { error: 'Unauthorized' }])
  }
  expect(router.seen).toEqual([])
})

it("answers the body reader's refusals in 0G's shape, and Venice's as before", async () => {
  const app = await start({ maxBodyBytes: 100 })
  const large = await call(app, 'POST', CHAT, { body: sealed })
  expect([large.status, large.json()]).toEqual([413, errorOf('body_too_large')])
  const encoded = await call(app, 'POST', CHAT, { body: 'x', headers: { 'content-encoding': 'nope' } })
  expect([encoded.status, encoded.json()]).toEqual([415, errorOf('invalid_request')])
  const broken = await call(app, 'POST', CHAT, { body: 'x', headers: { 'content-encoding': 'gzip' } })
  expect([broken.status, broken.json()]).toEqual([400, errorOf('invalid_request')])
  expect([...shown, ...printed].join('\n')).not.toMatch(/node_modules|\.js:\d|\bat /)
  expect(printed).toEqual([])

  const veniceLarge = await call(app, 'POST', '/api/v1/venice/chat/completions', { body: sealed })
  expect([veniceLarge.status, veniceLarge.headers.get('content-type')]).toEqual([413, 'text/html; charset=utf-8'])
  // Express logs this one itself, a moment later.
  await vi.waitFor(() => expect(printed.length).toBe(1))
  expect(venice.seen).toEqual([])
})

it('says the router was too slow, not absent, when it took the request', async () => {
  const late: typeof fetch = async () => {
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('Headers Timeout Error'), { code: 'UND_ERR_HEADERS_TIMEOUT' }) })
  }
  const chat = await call(await start({}, { fetch: late }), 'POST', CHAT, { body: sealed })
  expect([chat.status, chat.json()]).toEqual([504, errorOf('router_timeout')])

  // The 15 s limit, run as 50 ms: once before the headers and once in the middle of the body.
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  const limits = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(50))
  let now = NOW
  const app = await start({}, { now: () => now })
  for (const slow of [() => {}, (_request: unknown, res: Parameters<typeof answerAndHang>[0]) => answerAndHang(res)]) {
    answer = slow
    now += 10_000
    const list = await call(app, 'GET', '/api/v1/0g/models')
    expect([list.status, list.json()]).toEqual([504, errorOf('router_timeout')])
  }
  expect(limits.mock.calls).toEqual([[15_000], [15_000]])
  expect(printed).toEqual(['0g router_timeout: UND_ERR_HEADERS_TIMEOUT', '0g router_timeout: TimeoutError', '0g router_timeout: TimeoutError'])
})

it('answers an unexpected failure without its message', async () => {
  const broken = new Response(null, { status: 200 })
  Object.defineProperty(broken, 'headers', {
    get() {
      throw new RangeError(MARKER)
    }
  })
  const res = await call(await start({}, { fetch: async () => broken }), 'POST', CHAT, { body: sealed })
  expect([res.status, res.json()]).toEqual([500, errorOf('internal')])
  expect(printed).toEqual(['0g internal: RangeError'])
  expect(shown.join('\n')).not.toContain(MARKER)
})

it('cancels the request to 0G when the caller leaves, before the reply or during it', async () => {
  const app = await start()
  for (const hang of [() => {}, (_request: unknown, res: Parameters<typeof answerAndHang>[0]) => answerAndHang(res)]) {
    router.seen.length = 0
    answer = hang
    const leave = new AbortController()
    const reply = send(app, 'POST', CHAT, { body: sealed, signal: leave.signal })
    await vi.waitFor(() => expect(router.seen.length).toBe(1))
    if (hang.length > 0) await (await reply).body!.getReader().read()
    leave.abort()
    await reply.catch(() => {})
    await vi.waitFor(() => expect(router.seen[0]?.cancelled).toBe(true))
  }
  expect(printed).toEqual([])
})
