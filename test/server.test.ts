import { mkdtempSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { asServerConfig, loadConfig, type ServerConfig } from '../src/config.js'
import { veniceUrl } from '../src/proxy.js'
import type { ServerOptions } from '../src/server.js'
import { answerAsVenice, makeConfig, NOW, PRIVATE_HEADERS, readPieces, SECRET, sign, startApp, startStub, type Seen, type Stub } from './helpers.js'

let venice: Stub
let seen: Seen[]

beforeAll(async () => {
  venice = await startStub(answerAsVenice)
  seen = venice.seen
})
afterAll(async () => {
  await venice.stop()
})

const config = (overrides: Record<string, unknown> = {}): ServerConfig => makeConfig({ veniceBaseUrl: venice.url, ...overrides })
const start = async (cfg: ServerConfig = config(), options: ServerOptions = {}) => await startApp(cfg, options)

describe('config', () => {
  it('fills defaults and refuses a bad secret or a repeated key', () => {
    const cfg = asServerConfig({ veniceApiKey: 'v', apiKeys: { a: { key: 'k', secret: '0xABCD' } } })
    expect([cfg.httpHost, cfg.httpPort, cfg.veniceBaseUrl, cfg.timestampWindowSec, cfg.apiKeys.a?.enabled]).toEqual(['127.0.0.1', 8018, 'https://api.venice.ai', 300, true])
    expect(Buffer.from(cfg.apiKeys.a?.secret ?? []).toString('hex')).toBe('abcd')
    expect(() => asServerConfig({ veniceApiKey: 'v', apiKeys: { a: { key: 'k', secret: 'abc' } } })).toThrow('even-length hex')
    expect(() => asServerConfig({ veniceApiKey: 'v', apiKeys: { a: { key: 'k', secret: '00'.repeat(33) } } })).toThrow('at most 32 bytes')
    expect(() => asServerConfig({ veniceApiKey: 'v', apiKeys: { a: { key: 'k', secret: '00' }, b: { key: 'k', secret: '01' } } })).toThrow('listed twice')
  })

  it('takes 0G settings, off without a key, and refuses a key no header can carry without quoting it', () => {
    const read = (fields: Record<string, unknown>) => asServerConfig({ veniceApiKey: 'v', apiKeys: {}, ...fields })
    expect(read({})).toMatchObject({
      zeroGApiKey: undefined,
      zeroGBaseUrl: 'https://router-api-cloud.0g.ai',
      zeroGRpcUrl: 'https://evmrpc.0g.ai',
      zeroGContract: '0x47340d900bdFec2BD393c626E12ea0656F938d84'
    })
    expect(read({ zeroGContract: `0x${'aB'.repeat(20)}` }).zeroGContract).toBe(`0x${'aB'.repeat(20)}`)
    expect(read({ zeroGBaseUrl: 'http://localhost:1/', zeroGRpcUrl: 'https://rpc.example.com/v1?k=1' })).toMatchObject({ zeroGBaseUrl: 'http://localhost:1', zeroGRpcUrl: 'https://rpc.example.com/v1?k=1' })
    expect(read({ veniceBaseUrl: ' https://example.com:1 ' }).veniceBaseUrl).toBe('https://example.com:1')
    for (const url of ['rpc.example.com', 'ftp://example.com', '']) {
      expect(() => read({ zeroGBaseUrl: url })).toThrow('http or https')
      expect(() => read({ zeroGRpcUrl: url })).toThrow('http or https')
    }
    for (const url of ['api.venice.ai', 'https//api.venice.ai', '']) expect(() => read({ veniceBaseUrl: url })).toThrow('http or https')
    for (const field of ['veniceBaseUrl', 'zeroGBaseUrl', 'zeroGRpcUrl']) {
      const refusal = expect.objectContaining({ message: expect.not.stringContaining('hunter2') })
      expect(() => read({ [field]: 'https://user:hunter2@example.com' })).toThrow(refusal)
    }
    for (const path of ['/v1', '/?a=1', '//']) expect(() => read({ zeroGBaseUrl: `https://example.com${path}` })).toThrow('no path')
    for (const zeroGContract of ['0x47340d', '47340d900bdFec2BD393c626E12ea0656F938d84', '']) expect(() => read({ zeroGContract })).toThrow('40 hex digits')
    expect(read({ zeroGApiKey: '' }).zeroGApiKey).toBeUndefined()
    expect(read({ zeroGApiKey: 'sk-1' }).zeroGApiKey).toBe('sk-1')
    for (const end of ['\n', ' ', 'é']) {
      const refusal = expect.objectContaining({ message: expect.not.stringContaining('sk-1') })
      expect(() => read({ zeroGApiKey: `sk-1${end}` })).toThrow(refusal)
    }
  })

  it('reads a file and refuses an empty Venice key', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ems-'))
    const file = join(dir, 'config.json')
    writeFileSync(file, JSON.stringify({ veniceApiKey: 'v', apiKeys: {} }))
    expect(loadConfig(file).veniceApiKey).toBe('v')
    writeFileSync(file, JSON.stringify({ veniceApiKey: '', apiKeys: {} }))
    expect(() => loadConfig(file)).toThrow('veniceApiKey is empty')
  })
})

describe('the server', () => {
  it('names itself without a signature', async () => {
    const app = await start()
    const res = await fetch(`${app.origin}/`)
    expect(await res.json()).toEqual({ name: 'edge-model-server', version: expect.any(String) })
    expect((await fetch(`${app.origin}/nowhere`)).status).toBe(404)
    await app.stop()
  })

  it('passes a signed request through with the server key, and streams the answer', async () => {
    const app = await start()
    seen.length = 0
    const body = JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'héllo' }], stream: true })
    const res = await fetch(`${app.origin}/api/v1/venice/chat/completions?x=1`, {
      method: 'POST',
      headers: { ...sign('POST', '/api/v1/venice/chat/completions?x=1', body), 'content-type': 'application/json', 'x-venice-tee-client-pub-key': 'abc' },
      body
    })
    expect([res.status, res.headers.get('content-type'), res.headers.get('x-request-id')]).toEqual([200, 'text/event-stream', 'r1'])
    const pieces = await readPieces(res)
    expect(pieces.join('')).toBe('data: {"n":1}\n\ndata: {"n":2}\n\ndata: [DONE]\n\n')
    expect(pieces.length).toBeGreaterThan(1)
    const upstream = seen.at(-1)!
    expect([upstream.method, upstream.url, upstream.body]).toEqual(['POST', '/api/v1/chat/completions?x=1', body])
    expect(upstream.headers.authorization).toBe('Bearer VENICE-SERVER-KEY')
    expect(upstream.headers['x-timestamp']).toBeUndefined()
    expect(upstream.headers['x-venice-tee-client-pub-key']).toBe('abc')
    expect(app.lines.at(-1)).toMatch(/^POST \/api\/v1\/venice\/chat\/completions 200 \d+ms eddy$/)
    await app.stop()
  })

  it('forwards only the headers Venice needs, and never one that names the caller', async () => {
    const app = await start()
    const needed = {
      accept: 'text/event-stream',
      'content-type': 'application/octet-stream',
      'idempotency-key': 'i1',
      'x-encrypt-all-fields': 'true',
      'x-client-pub-key': 'c2',
      'x-encryption-version': '4',
      'x-model-pub-key': 'k2',
      'x-signing-algo': 'ed25519',
      'x-venice-model-id': 'm1',
      'x-venice-responses-mode': 'native',
      'x-venice-tee-client-pub-key': 'c1',
      'x-venice-tee-e2ee-version': 'near-v4',
      'x-venice-tee-model-pub-key': 'k1',
      'x-venice-tee-signing-algo': 'ecdsa',
      'x-venice-unknown-parameters': 'reject'
    }
    const kept = {
      ...PRIVATE_HEADERS,
      'true-client-ip': '203.0.113.7',
      'x-client-ip': '203.0.113.7',
      via: '1.1 203.0.113.7',
      referer: 'https://caller.example.com/',
      origin: 'https://caller.example.com',
      'x-payment': 'p1',
      'x-sign-in-with-x': 's1',
      'x-unheard-of': 'u1'
    }
    const path = '/api/v1/venice/chat/completions'
    seen.length = 0
    const res = await fetch(`${app.origin}${path}`, { method: 'POST', headers: { ...kept, ...needed, ...sign('POST', path, 'x') }, body: 'x' })
    expect(res.status).toBe(200)
    const { headers } = seen[0]!
    expect(headers).toMatchObject({ ...needed, authorization: 'Bearer VENICE-SERVER-KEY' })
    const ofFetch = ['accept-encoding', 'accept-language', 'connection', 'content-length', 'host', 'sec-fetch-mode', 'user-agent']
    expect(Object.keys(headers).filter(name => !(name in needed) && !ofFetch.includes(name))).toEqual(['authorization'])
    expect(JSON.stringify(headers)).not.toMatch(/203\.0\.113\.7|caller/)
    await app.stop()
  })

  it('returns the headers a caller needs, and no other', async () => {
    const needed = [
      'content-type',
      'content-disposition',
      'cache-control',
      'x-content-type-options',
      'vary',
      'retry-after',
      'x-ratelimit-limit',
      'x-ratelimit-remaining',
      'x-ratelimit-reset',
      'x-ratelimit-resets',
      'x-ratelimit-limit-requests',
      'x-ratelimit-remaining-requests',
      'x-ratelimit-reset-requests',
      'x-ratelimit-limit-tokens',
      'x-ratelimit-remaining-tokens',
      'x-ratelimit-reset-tokens',
      'x-ratelimit-type',
      'x-request-id',
      'x-inference-request-id',
      'idempotent-replayed',
      'x-venice-tee',
      'x-venice-tee-provider',
      'x-venice-tee-hardware',
      'x-venice-tee-e2ee-version',
      'x-venice-tee-model-pub-key',
      'x-venice-tee-signing-algo',
      'x-e2ee-applied',
      'x-e2ee-version',
      'x-e2ee-algo',
      'x-venice-model-id',
      'x-venice-model-name',
      'x-venice-ignored-parameters',
      'x-venice-responses-lane',
      'x-venice-responses-compat-reason',
      'x-venice-enhanced-prompt',
      'x-venice-inference-time',
      'x-venice-suggested-model-ids',
      'x-venice-rpc-credits',
      'x-venice-rpc-cost-usd',
      'deprecation',
      'sunset',
      'link',
      'x-venice-deprecated',
      'x-venice-deprecated-replacement',
      'x-venice-model-deprecation-date',
      'x-venice-model-deprecation-warning',
      'x-next-cursor',
      'x-pagination-limit',
      'x-pagination-page',
      'x-pagination-total',
      'x-pagination-total-pages',
      'x-venice-is-blurred',
      'x-venice-is-content-violation',
      'x-venice-is-adult-model-content-violation',
      'x-venice-contains-minor',
      'x-venice-content-violation-count',
      'x-venice-audio-format',
      'x-venice-audio-duration',
      'x-venice-audio-subtitle',
      'x-venice-is-draft',
      'x-venice-draft-task-id',
      'x-venice-draft-expires-at',
      'x-venice-can-upgrade-to-hd'
    ]
    const sent = Object.fromEntries(needed.map((name, index) => [name, `v${index}`]))
    const stub = await startStub((_request, res) => {
      res.writeHead(429, { ...sent, 'x-unheard-of': 'u1' })
      res.end('{"error":"slow down"}')
    })
    const app = await start(config({ veniceBaseUrl: stub.url }))
    const path = '/api/v1/venice/chat/completions'
    const res = await fetch(`${app.origin}${path}`, { method: 'POST', headers: sign('POST', path, 'x'), body: 'x' })
    expect([res.status, await res.text()]).toEqual([429, '{"error":"slow down"}'])
    const ofNode = ['connection', 'date', 'keep-alive', 'transfer-encoding']
    expect(Object.fromEntries([...res.headers].filter(([name]) => !ofNode.includes(name)))).toEqual(sent)
    await app.stop()
    await stub.stop()
  })

  it('returns a compressed answer decoded, without its encoding and length', async () => {
    const stub = await startStub((_request, res) => {
      const zipped = gzipSync('{"ok":true}')
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': zipped.length })
      res.end(zipped)
    })
    const app = await start(config({ veniceBaseUrl: stub.url }))
    const path = '/api/v1/venice/models'
    const res = await fetch(`${app.origin}${path}`, { headers: sign('GET', path, '') })
    expect(['content-type', 'content-encoding', 'content-length'].map(name => res.headers.get(name))).toEqual(['application/json', null, null])
    expect(await res.json()).toEqual({ ok: true })
    await app.stop()
    await stub.stop()
  })

  it('answers 502 when Venice redirects', async () => {
    const stub = await startStub((_request, res) => {
      res.writeHead(308, { location: 'https://example.com/elsewhere' })
      res.end('moved')
    })
    const app = await start(config({ veniceBaseUrl: stub.url }))
    const printed = vi.spyOn(console, 'error').mockImplementation(() => {})
    const path = '/api/v1/venice/models'
    const res = await fetch(`${app.origin}${path}`, { headers: sign('GET', path, ''), redirect: 'manual' })
    expect([res.status, await res.json()]).toEqual([502, { error: 'Venice did not answer' }])
    expect(printed.mock.calls).toEqual([['venice answered with a redirect: 308']])
    printed.mockRestore()
    await app.stop()
    await stub.stop()
  })

  it('serves no provider at a path that names none', async () => {
    const app = await start()
    seen.length = 0
    for (const path of ['/api/v1/chat/completions', '/api/v1/models', '/api/v1/venicefoo', '/api/v1/models/venice/x', '/api/v1', '/api/v1x']) {
      for (const method of ['GET', 'POST']) {
        const res = await fetch(`${app.origin}${path}`, { method, headers: sign(method, path, ''), redirect: 'manual' })
        expect([method, path, res.status, await res.json()]).toEqual([method, path, 404, { error: 'Not found' }])
      }
    }
    expect(seen).toEqual([])
    await app.stop()
  })

  it("sends its key nowhere but under Venice's /api/v1", async () => {
    const base = 'https://api.venice.ai'
    const inside = {
      '/api/v1/venice/chat/completions?x=/api/v1/venice/': '/api/v1/chat/completions?x=/api/v1/venice/',
      '/api/v1/venice': '/api/v1',
      '/api/v1/venice?x=1': '/api/v1?x=1',
      '/api/v1/venice/venice/x': '/api/v1/venice/x',
      '/api/v1/Venice/models': '/api/v1/models',
      '/api/v1/venice/models?x=/../..': '/api/v1/models?x=/../..',
      '/api/v1/venice/a/../models': '/api/v1/a/../models',
      '/api/v1/venice/%zz': '/api/v1/%zz',
      '/api/v1/venice/a..b/..c': '/api/v1/a..b/..c'
    }
    for (const [target, path] of Object.entries(inside)) expect(veniceUrl(base, target)).toBe(`${base}${path}`)
    const outside = [
      'rforce://x/api/v1/venice/models',
      'http://example.com/api/v1/venice/models',
      '/api/v1/venice/../../admin',
      '/api/v1/venice/%2e%2e/admin',
      '/api/v1/venice/..%2Fadmin',
      '/api/v1/%76enice/models',
      '/api/v1//venice/models',
      '/api/v1/venice/a%2F..%2f..%2Fadmin',
      '/api/v1/venice/..%5cadmin',
      '/api/v1/venice/..',
      '/api/v1/venicefoo',
      '/api/v1/models'
    ]
    for (const target of outside) expect([target, veniceUrl(base, target)]).toEqual([target, undefined])

    // Over a raw socket, as fetch would tidy these targets first.
    const app = await start()
    seen.length = 0
    for (const path of outside.slice(0, 7)) {
      const status = await new Promise((resolve, reject) => {
        const req = httpRequest({ port: new URL(app.origin).port, host: '127.0.0.1', path, headers: sign('GET', path, '') }, res => {
          res.resume()
          resolve(res.statusCode)
        })
        req.on('error', reject).end()
      })
      expect([path, status]).toEqual([path, 404])
    }
    expect(seen).toEqual([])
    await app.stop()
  })

  it('sends a path with escapes in it on to Venice as it came', async () => {
    const app = await start()
    for (const name of ['a%20b', '%22a%22', '%3Ca%3E', '%5Ea', '%60a', '%7Ba%7D', '%7F', '%25', 'caf%C3%A9', 'org%2Fmodel']) {
      const path = `/api/v1/venice/models/${name}?q=%20%252F`
      const res = await fetch(`${app.origin}${path}`, { headers: sign('GET', path, '') })
      expect([res.status, seen.at(-1)?.url]).toEqual([200, path.replace('/venice', '')])
    }
    await app.stop()
  })

  it('refuses a body it cannot read without showing a stack trace', async () => {
    const app = await start()
    const printed = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await fetch(`${app.origin}/api/v1/venice/models`, { method: 'POST', headers: { 'content-encoding': 'nope' }, body: 'x' })
    // Express logs this one itself, a moment later.
    await vi.waitFor(() => expect(printed).toHaveBeenCalled())
    printed.mockRestore()
    expect(res.status).toBe(415)
    expect(await res.text()).not.toMatch(/node_modules|\.js:\d/)
    await app.stop()
  })

  it('cancels the request to Venice when the caller leaves mid-stream', async () => {
    const app = await start()
    const printed = vi.spyOn(console, 'error').mockImplementation(() => {})
    const path = '/api/v1/venice/hang'
    seen.length = 0
    const leave = new AbortController()
    const res = await fetch(`${app.origin}${path}`, { headers: sign('GET', path, ''), signal: leave.signal })
    await res.body!.getReader().read()
    expect(seen[0]).toMatchObject({ url: '/api/v1/hang', cancelled: false })
    leave.abort()
    await vi.waitFor(() => expect(seen[0]?.cancelled).toBe(true))
    await app.stop()
    expect(printed).not.toHaveBeenCalled()
    printed.mockRestore()
  })

  it('passes a GET with its query, and a Venice error, through', async () => {
    const app = await start()
    const path = '/api/v1/venice/tee/attestation?model=m&nonce=n1'
    const ok = await fetch(`${app.origin}${path}`, { headers: sign('GET', path, '') })
    expect([ok.status, await ok.json(), seen.at(-1)?.url]).toEqual([200, { ok: true }, '/api/v1/tee/attestation?model=m&nonce=n1'])
    const missing = await fetch(`${app.origin}/api/v1/venice/missing`, { headers: sign('GET', '/api/v1/venice/missing', '') })
    expect([missing.status, await missing.json()]).toEqual([404, { error: 'no such thing' }])
    await app.stop()
  })

  it('refuses every unsigned, mis-signed, stale or unknown request the same way', async () => {
    const app = await start()
    const path = '/api/v1/venice/models'
    const cases: Array<Record<string, string>> = [
      {},
      { authorization: 'Bearer something' },
      { ...sign('GET', path, ''), 'x-timestamp': 'soon' },
      sign('GET', path, '', 'eddyKey', SECRET, String(NOW / 1000 - 301)),
      sign('GET', path, '', 'eddyKey', Buffer.from('ff', 'hex')),
      sign('GET', path, '', 'nobody'),
      sign('GET', path, '', 'oldKey'),
      sign('GET', '/api/v1/venice/other', ''),
      { authorization: 'HMAC eddyKey AAAA', 'x-timestamp': String(NOW / 1000) }
    ]
    for (const headers of cases) {
      const res = await fetch(`${app.origin}${path}`, { headers })
      expect([res.status, await res.json()]).toEqual([401, { error: 'Unauthorized' }])
    }
    // A body changed after signing.
    const tampered = await fetch(`${app.origin}${path}`, { method: 'POST', headers: sign('POST', path, '{"a":1}'), body: '{"a":2}' })
    expect(tampered.status).toBe(401)
    await app.stop()
  })

  it('answers 502 when Venice cannot be reached', async () => {
    const app = await start(config({ veniceBaseUrl: 'http://127.0.0.1:1' }))
    const res = await fetch(`${app.origin}/api/v1/venice/models`, { headers: sign('GET', '/api/v1/venice/models', '') })
    expect([res.status, await res.json()]).toEqual([502, { error: 'Venice did not answer' }])
    await app.stop()

    const printed = vi.spyOn(console, 'error').mockImplementation(() => {})
    const badKey = await start(config({ veniceApiKey: 'sk-hunter2\nx' }))
    expect((await fetch(`${badKey.origin}/api/v1/venice/models`, { headers: sign('GET', '/api/v1/venice/models', '') })).status).toBe(502)
    expect(printed.mock.calls).toEqual([['venice unreachable: TypeError']])
    printed.mockRestore()
    await badKey.stop()
  })

  it('ends an answer with no body, and survives Venice breaking off', async () => {
    const empty: typeof fetch = async () => new Response(null, { status: 204 })
    const app = await start(config(), { fetch: empty })
    const res = await fetch(`${app.origin}/api/v1/venice/models`, { headers: sign('GET', '/api/v1/venice/models', '') })
    expect(res.status).toBe(204)
    await app.stop()

    const broken: typeof fetch = async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: 1\n\n'))
            controller.error(new Error('cut'))
          }
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } }
      )
    const app2 = await start(config(), { fetch: broken })
    const printed = vi.spyOn(console, 'error').mockImplementation(() => {})
    const cut = await fetch(`${app2.origin}/api/v1/venice/chat/completions`, { method: 'POST', headers: sign('POST', '/api/v1/venice/chat/completions', 'x'), body: 'x' })
    await expect(cut.text()).rejects.toThrow()
    expect(printed.mock.calls).toEqual([['venice broke off mid-answer: Error']])
    printed.mockRestore()
    await app2.stop()
  })
})
