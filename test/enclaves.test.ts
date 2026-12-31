import { createSocket } from 'node:dgram'
import type { LookupAddress } from 'node:dns'
import { Resolver } from 'node:dns/promises'
import { readFileSync } from 'node:fs'
import { request as httpRequest, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { decodeService, enclaveOrigin, Enclaves, isPublicAddress, publicLookup, type EnclaveOptions, type EnclaveRequest, type EnclaveResolver } from '../src/enclaves.js'
import { SharedCalls } from '../src/sharedCalls.js'
import { answerAndHang, answerAsVenice, answerFromChain, answerJson, encodeService, makeConfig, NOW, PRIVATE_HEADERS, sign, startApp, startStub, ZERO_G_KEY, type App, type Seen, type Stub } from './helpers.js'

const ADDRESS = `0x${'ab'.repeat(20)}`
const OTHER = `0x${'cd'.repeat(20)}`
const RPC = 'https://rpc.example.com'
const HOST = 'https://enclave.example.com'
const never = (): AbortSignal => new AbortController().signal

let printed: string[]
const cleanups: Array<() => unknown> = []
beforeEach(() => {
  printed = []
  vi.spyOn(console, 'error').mockImplementation((...parts) => void printed.push(parts.join(' ')))
})
afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** Limits run out after 50 ms; `limits` records the ones asked for. */
function shortLimits() {
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  return vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(50))
}

/** A `fetch` that answers the chain's endpoint with `answer` and passes anything else on. */
function chainFetch(answer: (body: string) => Response | Promise<Response>) {
  const calls: RequestInit[] = []
  const fetchImpl: typeof fetch = async (url, init) => {
    if (url !== RPC) return await fetch(url, init)
    calls.push(init ?? {})
    return await answer(String(init?.body))
  }
  return { calls, fetch: fetchImpl }
}
const chainOf = (services: Record<string, string>) => chainFetch(body => Response.json(answerFromChain(services, body)))

const config = (overrides: Record<string, unknown> = {}) => makeConfig({ zeroGApiKey: ZERO_G_KEY, zeroGBaseUrl: 'http://127.0.0.1:9', zeroGRpcUrl: RPC, ...overrides })
const codeOf = async (promise: Promise<unknown>): Promise<unknown> =>
  await promise.then(
    () => 'answered',
    error => error.code
  )

describe('decodeService', () => {
  const recorded = JSON.parse(readFileSync(new URL('service-reply.json', import.meta.url), 'utf8')) as { address: string; url: string; words: string[] }
  const withWord = (at: number, value: number | string): string => {
    const words = [...recorded.words]
    words[at] = BigInt(value).toString(16).padStart(64, '0')
    return `0x${words.join('')}`
  }

  it("reads the live contract's reply", () => {
    expect(decodeService(`0x${recorded.words.join('')}`, recorded.address)).toEqual({ url: recorded.url, acknowledged: true })
    expect(decodeService(encodeService(ADDRESS, HOST), ADDRESS)).toEqual({ url: HOST, acknowledged: true })
  })

  it('takes only a flag of exactly 1 as acknowledged', () => {
    for (const flag of [0, 2]) expect(decodeService(withWord(11, flag), recorded.address).acknowledged).toBe(false)
  })

  it.each([
    ['no text', undefined],
    ['nothing', '0x'],
    ['a part of a word', `0x${recorded.words.join('').slice(0, -2)}`],
    ['another first offset', withWord(0, 64)],
    ['a huge first offset', withWord(0, `0x${'f'.repeat(64)}`)],
    ["another provider's address", withWord(1, OTHER)],
    ['a URL offset past the end', withWord(3, 100_000)],
    ['a URL offset at the end', withWord(3, (recorded.words.length - 1) * 32)],
    ['a URL length past the end', withWord(14, 100_000)],
    ['a URL that runs over the end', withWord(14, (recorded.words.length - 1) * 32)],
    ['a reply cut in the struct', `0x${recorded.words.slice(0, 8).join('')}`],
    ['a reply cut in the URL', `0x${recorded.words.slice(0, 16).join('')}`]
  ])('refuses %s', (_name, reply) => {
    expect(() => decodeService(reply, recorded.address)).toThrow()
  })
})

describe('enclaveOrigin', () => {
  it('accepts a plain https origin, with or without /v1', () => {
    for (const path of ['', '/', '/v1', '/v1/']) expect(enclaveOrigin(`${HOST}${path}`)).toBe(HOST)
    expect(enclaveOrigin(`${HOST}:443/v1`)).toBe(HOST)
  })

  it.each([
    'http://enclave.example.com',
    'https://enclave.example.com:8443',
    'https://user@enclave.example.com',
    'https://user:pass@enclave.example.com',
    'https://127.0.0.1',
    'https://2130706433',
    'https://0x7f.1',
    'https://127.0.0.1.',
    'https://8.8.8.8',
    'https://[::1]',
    'https://localhost',
    'https://a.localhost',
    'https://localhost.',
    'https://LOCALHOST',
    'https://enclave.example.com/v2',
    'https://enclave.example.com/v1/quote',
    'https://enclave.example.com/?a=1',
    'https://enclave.example.com/#a',
    'file:///etc/passwd',
    'not a url',
    ''
  ])('refuses %s', url => {
    expect(enclaveOrigin(url)).toBeUndefined()
  })
})

describe('isPublicAddress', () => {
  it.each([
    ['0.0.0.0', '0.255.255.255'],
    ['10.0.0.0', '10.255.255.255'],
    ['100.64.0.0', '100.127.255.255'],
    ['127.0.0.0', '127.255.255.255'],
    ['169.254.0.0', '169.254.255.255'],
    ['172.16.0.0', '172.31.255.255'],
    ['192.0.0.0', '192.0.0.255'],
    ['192.0.2.0', '192.0.2.255'],
    ['192.88.99.0', '192.88.99.255'],
    ['192.168.0.0', '192.168.255.255'],
    ['198.18.0.0', '198.19.255.255'],
    ['198.51.100.0', '198.51.100.255'],
    ['203.0.113.0', '203.0.113.255'],
    ['224.0.0.0', '239.255.255.255'],
    ['240.0.0.0', '255.255.255.255'],
    ['2001::', '2001:1ff:ffff:ffff:ffff:ffff:ffff:ffff'],
    ['2001:db8::', '2001:db8:ffff:ffff:ffff:ffff:ffff:ffff'],
    ['2002::', '2002:ffff:ffff:ffff:ffff:ffff:ffff:ffff'],
    ['3fff::', '3fff:fff:ffff:ffff:ffff:ffff:ffff:ffff'],
    ['::', '1fff:ffff:ffff:ffff:ffff:ffff:ffff:ffff'],
    ['4000::', 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff'],
    ['::ffff:127.0.0.1', '::ffff:8.8.8.8'],
    ['64:ff9b::7f00:1', '::1'],
    ['fd00::1', 'fe80::1'],
    ['', 'enclave.example.com']
  ])('refuses %s and %s', (first, last) => {
    expect([isPublicAddress(first), isPublicAddress(last)]).toEqual([false, false])
  })

  it('accepts public addresses, up to the edges of the blocks', () => {
    for (const address of ['8.8.8.8', '1.0.0.0', '9.255.255.255', '11.0.0.0', '172.32.0.0', '192.0.1.0', '223.255.255.255', '2606:4700::1111', '2001:200::', '2003::', '3fff:1000::']) {
      expect([address, isPublicAddress(address)]).toEqual([address, true])
    }
  })
})

function resolverOf(v4: string[] | Error, v6: string[] | Error = new Error('none')) {
  const answer = (found: string[] | Error) => async () => {
    if (found instanceof Error) throw found
    return found
  }
  return { resolve4: vi.fn(answer(v4)), resolve6: vi.fn(answer(v6)), cancel: vi.fn() } satisfies EnclaveResolver
}

describe('publicLookup', () => {
  const look = async (resolver: EnclaveResolver, all: boolean) =>
    await new Promise<unknown>(resolve =>
      publicLookup(resolver)('enclave.example.com', { all }, (error, address: string | LookupAddress[], family) => resolve(error == null ? [address, family] : (error as { code?: string }).code))
    )

  it('answers both forms from A records, AAAA records or both', async () => {
    const [v4, v6] = ['8.8.8.8', '2606:4700::1111']
    expect(await look(resolverOf([v4], [v6]), true)).toEqual([[{ address: v4, family: 4 }, { address: v6, family: 6 }], undefined])
    expect(await look(resolverOf([v4]), false)).toEqual([v4, 4])
    expect(await look(resolverOf(new Error('none'), [v6]), false)).toEqual([v6, 6])
    expect(await look(resolverOf(new Error('none'), [v6]), true)).toEqual([[{ address: v6, family: 6 }], undefined])
  })

  it('does not wait for a family that never answers', async () => {
    const silent = async () => await new Promise<string[]>(() => {})
    expect(await look({ resolve4: async () => ['8.8.8.8'], resolve6: silent, cancel() {} }, false)).toEqual(['8.8.8.8', 4])
    expect(await look({ resolve4: silent, resolve6: async () => ['::1'], cancel() {} }, true)).toBe('enclave_url_refused')
    // IPv4 is worth a longer wait, as not every host has a route for IPv6.
    const late = async () => await new Promise<string[]>(resolve => setTimeout(resolve, 400, ['8.8.8.8']))
    expect(await look({ resolve4: late, resolve6: async () => ['2606:4700::1111'], cancel() {} }, true)).toEqual([[{ address: '2606:4700::1111', family: 6 }, { address: '8.8.8.8', family: 4 }], undefined])
    expect(await look(resolverOf([], []), true)).toBe('enclave_failed')
  })

  it('fails when nothing is found, or anything found is not public', async () => {
    expect(await look(resolverOf(new Error('none')), true)).toBe('enclave_failed')
    expect(await look(resolverOf(['8.8.8.8', '10.0.0.1']), true)).toBe('enclave_url_refused')
    expect(await look(resolverOf(['8.8.8.8'], ['::1']), false)).toBe('enclave_url_refused')
  })
})

/** An `enclaveRequest` that sends every enclave request to a local stub, past the lookup. */
const requestTo =
  (stub: Stub): EnclaveRequest =>
  (url, options, callback) =>
    httpRequest(`${stub.url}${url.slice(HOST.length)}`, { ...options, lookup: undefined }, callback)

const answerAsEnclave = (request: Seen, res: ServerResponse): void => {
  if (request.url === '/v1/quote?legacy=false') answerJson(res, 200, { quote: '00' }, { 'zg-quote-signature': '0xabcd', 'set-cookie': 'a=1' })
  else answerJson(res, 200, { text: 't' })
}

async function enclaveStub(answer: Parameters<typeof startStub>[0] = answerAsEnclave): Promise<Stub> {
  const stub = await startStub(answer)
  cleanups.push(stub.stop)
  return stub
}

describe('chain lookups', () => {
  it('answers a code for each way the chain can fail', async () => {
    const cases: Array<[string, (body: string) => Response | Promise<Response>]> = [
      ['enclave_not_registered', body => Response.json(answerFromChain({}, body))],
      ['enclave_not_registered', body => Response.json(answerFromChain({ [ADDRESS]: encodeService(ADDRESS, HOST, 0) }, body))],
      ['chain_unreachable', () => Response.json({ error: { code: -32000, message: 'busy' } })],
      ['chain_unreachable', () => new Response('execution reverted', { status: 500 })],
      ['chain_unreachable', () => new Response('<html>')],
      ['chain_unreachable', () => Response.json({ result: '0x' })],
      ['chain_unreachable', async () => await Promise.reject(new TypeError('fetch failed'))],
      ['enclave_url_refused', body => Response.json(answerFromChain({ [ADDRESS]: encodeService(ADDRESS, 'https://localhost') }, body))]
    ]
    for (const [code, answer] of cases) {
      const enclaves = new Enclaves(config(), { fetch: chainFetch(answer).fetch })
      expect(await codeOf(enclaves.quote(ADDRESS, never()))).toBe(code)
    }
  })

  it('gives the chain 5 seconds', async () => {
    const limits = shortLimits()
    const hangs: typeof fetch = async (_url, init) => await new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)))
    expect(await codeOf(new Enclaves(config(), { fetch: hangs }).quote(ADDRESS, never()))).toBe('chain_unreachable')
    expect(limits.mock.calls).toEqual([[5000]])
  })

  it('shares a lookup, keeps an acknowledged service for 60 s, and sends the chain only the address', async () => {
    let now = NOW
    const chain = chainOf({ [ADDRESS]: encodeService(ADDRESS, HOST) })
    const enclaves = new Enclaves(config(), { fetch: chain.fetch, now: () => now, enclaveRequest: requestTo(await enclaveStub()) })
    await Promise.all([enclaves.quote(ADDRESS, never()), enclaves.signature(ADDRESS, 'x', never())])
    now += 59_999
    await enclaves.quote(ADDRESS, never())
    expect(chain.calls.length).toBe(1)
    now += 1
    await enclaves.quote(ADDRESS, never())
    expect(chain.calls.length).toBe(2)
    expect(chain.calls[0]?.headers).toEqual({ 'content-type': 'application/json' })
    expect(JSON.parse(String(chain.calls[0]?.body)).params).toEqual([{ to: '0x47340d900bdFec2BD393c626E12ea0656F938d84', data: `0x15a52302${'0'.repeat(24)}${ADDRESS.slice(2)}` }, 'latest'])
  })

  it.each([
    ['an unregistered address', (body: string) => Response.json(answerFromChain({}, body))],
    ['an unacknowledged signer', (body: string) => Response.json(answerFromChain({ [ADDRESS]: encodeService(ADDRESS, HOST, 0) }, body))],
    ['a failing chain', () => new Response('', { status: 503 })]
  ])('keeps the refusal of %s for 10 s', async (_name, answer) => {
    let now = NOW
    const chain = chainFetch(answer)
    const enclaves = new Enclaves(config(), { fetch: chain.fetch, now: () => now })
    for (let i = 0; i < 5; i++) expect(await codeOf(enclaves.quote(ADDRESS, never()))).not.toBe('answered')
    now += 9_999
    await codeOf(enclaves.quote(ADDRESS, never()))
    expect(chain.calls.length).toBe(1)
    now += 1
    await codeOf(enclaves.quote(ADDRESS, never()))
    expect(chain.calls.length).toBe(2)
  })

  it('keeps 1,000 refusals at most, and no refusal pushes out a real enclave', async () => {
    const chain = chainOf({ [ADDRESS]: encodeService(ADDRESS, HOST) })
    const enclaves = new Enclaves(config(), { fetch: chain.fetch, now: () => NOW, enclaveRequest: requestTo(await enclaveStub()) })
    const made = (n: number): string => `0x${n.toString(16).padStart(40, '0')}`
    await enclaves.quote(ADDRESS, never())
    for (let n = 0; n <= 1000; n++) await codeOf(enclaves.quote(made(n), never()))
    expect(chain.calls.length).toBe(1002)
    await enclaves.quote(ADDRESS, never())
    for (const n of [1, 1000]) await codeOf(enclaves.quote(made(n), never()))
    expect(chain.calls.length).toBe(1002)
    await codeOf(enclaves.quote(made(0), never()))
    expect(chain.calls.length).toBe(1003)
  })

  it('opens 32 chain calls at most, and does not keep the refusal of the next', async () => {
    const answers: Array<() => void> = []
    const chain = chainFetch(async body => {
      await new Promise<void>(resolve => answers.push(resolve))
      return Response.json(answerFromChain({}, body))
    })
    const enclaves = new Enclaves(config(), { fetch: chain.fetch })
    const open = Array.from({ length: 32 }, async (_, n) => await codeOf(enclaves.quote(`0x${String(n).padStart(40, '0')}`, never())))
    await vi.waitFor(() => expect(answers.length).toBe(32))
    expect(await codeOf(enclaves.quote(OTHER, never()))).toBe('chain_busy')
    answers[0]?.()
    expect(await open[0]).toBe('enclave_not_registered')
    const again = codeOf(enclaves.quote(OTHER, never()))
    await vi.waitFor(() => expect(answers.length).toBe(33))
    for (const answer of answers) answer()
    expect(await again).toBe('enclave_not_registered')
    await Promise.all(open)
  })
})

it('looks up a known enclave again though made-up addresses fill the limit', async () => {
  let now = NOW
  let hold = false
  const chain = chainFetch(async body => {
    if (hold && !body.includes(ADDRESS.slice(2))) await new Promise(() => {})
    return Response.json(answerFromChain({ [ADDRESS]: encodeService(ADDRESS, HOST) }, body))
  })
  const enclaves = new Enclaves(config(), { fetch: chain.fetch, now: () => now, enclaveRequest: requestTo(await enclaveStub()) })
  await enclaves.quote(ADDRESS, never())
  hold = true
  for (let n = 0; n < 32; n++) void enclaves.quote(`0x${String(n).padStart(40, '0')}`, never())
  now += 60_000
  expect(await codeOf(enclaves.quote(OTHER, never()))).toBe('chain_busy')
  expect(await codeOf(enclaves.quote(ADDRESS, never()))).toBe('answered')
  expect(chain.calls.length).toBe(34)
})

describe('the enclave routes', () => {
  const QUOTE = `/api/v1/0g/enclaves/${ADDRESS}/quote`
  const SIGNATURE = `/api/v1/0g/enclaves/${ADDRESS}/proxy/signature/res-1_A`

  async function start(options: EnclaveOptions = {}, overrides: Record<string, unknown> = {}) {
    const chain = chainOf({ [ADDRESS]: encodeService(ADDRESS, HOST) })
    const app = await startApp(config(overrides), { fetch: chain.fetch, ...options })
    cleanups.push(app.stop)
    return { app, chain }
  }
  const get = async (app: App, path: string, init: RequestInit = {}): Promise<Response> =>
    await fetch(`${app.origin}${path}`, { ...init, headers: { ...PRIVATE_HEADERS, ...sign('GET', path, '') } })
  const codeAt = async (app: App, path: string) => {
    const res = await get(app, path)
    return [res.status, (await res.json()).error?.code]
  }

  it("returns an enclave's bytes unchanged and tells it nothing about the caller", async () => {
    const enclave = await enclaveStub()
    const { app } = await start({ enclaveRequest: requestTo(enclave) })
    const quote = await get(app, QUOTE.replace(ADDRESS, ADDRESS.toUpperCase().replace('0X', '0x')))
    expect([quote.status, await quote.text()]).toEqual([200, '{"quote":"00"}'])
    expect(['content-type', 'x-content-type-options', 'zg-quote-signature', 'set-cookie'].map(name => quote.headers.get(name))).toEqual(['application/json', 'nosniff', '0xabcd', null])
    const signature = await get(app, SIGNATURE)
    expect([signature.status, await signature.text(), signature.headers.get('zg-quote-signature')]).toEqual([200, '{"text":"t"}', null])

    expect(enclave.seen.map(({ method, url }) => `${method} ${url}`)).toEqual(['GET /v1/quote?legacy=false', 'GET /v1/proxy/signature/res-1_A'])
    for (const { headers } of enclave.seen) expect(Object.keys(headers).sort()).toEqual(['accept', 'connection', 'host'])
  })

  it('leaves out a malformed quote signature', async () => {
    const enclave = await enclaveStub((_request, res) => answerJson(res, 200, {}, { 'zg-quote-signature': 'trust me' }))
    const res = await get((await start({ enclaveRequest: requestTo(enclave) })).app, QUOTE)
    expect([res.status, res.headers.get('zg-quote-signature')]).toEqual([200, null])
  })

  it('answers a code for each way an enclave can fail, and none of its text', async () => {
    let answer = answerAsEnclave
    const enclave = await enclaveStub((request, res) => answer(request, res))
    const { app } = await start({ enclaveRequest: requestTo(enclave) })
    const status = (code: number) => (_request: Seen, res: ServerResponse) => answerJson(res, code, { error: 'MARKER' }, { location: 'https://example.com' })
    const sized = (bytes: number) => (_request: Seen, res: ServerResponse) => res.writeHead(200).end(Buffer.alloc(bytes, 'x'))
    const cut = (_request: Seen, res: ServerResponse): void => {
      res.writeHead(200, { 'content-length': '100' }).write('half', () => res.destroy())
    }
    const cases: Array<[string, typeof answer, number, string]> = [
      [QUOTE, status(404), 502, 'enclave_failed'],
      [SIGNATURE, status(404), 404, 'signature_not_found'],
      [QUOTE, status(500), 502, 'enclave_failed'],
      [SIGNATURE, status(500), 502, 'enclave_failed'],
      [QUOTE, status(302), 502, 'enclave_failed'],
      [QUOTE, sized(1024 * 1024 + 1), 502, 'enclave_failed'],
      [SIGNATURE, sized(64 * 1024 + 1), 502, 'enclave_failed'],
      [QUOTE, cut, 502, 'enclave_failed']
    ]
    for (const [path, next, expected, code] of cases) {
      answer = next
      const res = await get(app, path)
      const text = await res.text()
      expect([path, res.status, JSON.parse(text).error.code]).toEqual([path, expected, code])
      expect(text + printed.join('\n')).not.toContain('MARKER')
    }
    answer = sized(1024 * 1024)
    expect((await get(app, QUOTE)).status).toBe(200)
  })

  it('gives a quote 15 seconds and a signature 10', async () => {
    const limits = shortLimits()
    const { app } = await start({ enclaveRequest: requestTo(await enclaveStub((_request, res) => answerAndHang(res))) })
    expect(await codeAt(app, QUOTE)).toEqual([504, 'enclave_timeout'])
    expect(await codeAt(app, SIGNATURE)).toEqual([504, 'enclave_timeout'])
    expect(limits.mock.calls).toEqual([[5000], [15_000], [10_000]])
  })

  it('shares one quote among those who ask at once, until the last of them leaves', async () => {
    const joined = vi.spyOn(SharedCalls.prototype, 'get')
    const waiting: ServerResponse[] = []
    const enclave = await enclaveStub((_request, res) => void waiting.push(res))
    const { app } = await start({ enclaveRequest: requestTo(enclave) })
    const finish = (): void => answerJson(waiting.at(-1)!, 200, { n: waiting.length }, { 'zg-quote-signature': `0x${waiting.length}` })

    const leaver = new AbortController()
    const left = get(app, QUOTE, { signal: leaver.signal }).catch(error => error.name)
    const many = Array.from({ length: 50 }, async () => {
      const res = await get(app, QUOTE)
      return [res.status, res.headers.get('zg-quote-signature'), await res.text()].join(' ')
    })
    const asking = (): number => joined.mock.calls.filter(([key]) => key.includes(HOST)).length
    await vi.waitFor(() => expect([asking(), waiting.length]).toEqual([51, 1]), 5000)
    leaver.abort()
    expect(await left).toBe('AbortError')
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(enclave.seen[0]?.cancelled).toBe(false)
    finish()
    expect(new Set(await Promise.all(many))).toEqual(new Set(['200 0x1 {"n":1}']))
    expect(enclave.seen.length).toBe(1)

    // A finished quote is not kept, and a request everybody left is cancelled.
    const all = new AbortController()
    const gone = Array.from({ length: 3 }, async () => await get(app, QUOTE, { signal: all.signal }).catch(error => error.name))
    await vi.waitFor(() => expect([asking(), enclave.seen.length]).toEqual([54, 2]), 5000)
    all.abort()
    expect(await Promise.all(gone)).toEqual(Array(3).fill('AbortError'))
    await vi.waitFor(() => expect(enclave.seen[1]?.cancelled).toBe(true))
  })

  it('cancels a signature request when its caller leaves', async () => {
    const enclave = await enclaveStub(() => {})
    const { app } = await start({ enclaveRequest: requestTo(enclave) })
    const leave = new AbortController()
    const reply = get(app, SIGNATURE, { signal: leave.signal }).catch(error => error.name)
    await vi.waitFor(() => expect(enclave.seen.length).toBe(1))
    leave.abort()
    expect(await reply).toBe('AbortError')
    await vi.waitFor(() => expect(enclave.seen[0]?.cancelled).toBe(true))
    expect(printed).toEqual([])
  })

  it('refuses a bad address, id or escape without asking the chain', async () => {
    const { app, chain } = await start()
    const base = '/api/v1/0g/enclaves'
    for (const [path, code] of [
      [`${base}/0x12/quote`, 'invalid_enclave'],
      [`${base}/https%3A%2F%2Fexample.com/quote`, 'invalid_enclave'],
      [`${base}/${ADDRESS}0/proxy/signature/a`, 'invalid_enclave'],
      [`${base}/${ADDRESS}/proxy/signature/a%2Fb`, 'invalid_signature_id'],
      [`${base}/${ADDRESS}/proxy/signature/${'a'.repeat(65)}`, 'invalid_signature_id'],
      [`${base}/%zz/quote`, 'invalid_request']
    ] as const) {
      const res = await get(app, path)
      const text = await res.text()
      expect([path, res.status, JSON.parse(text).error.code]).toEqual([path, 400, code])
      expect(text).not.toMatch(/node_modules|\.js:\d|%zz/)
    }
    expect([chain.calls, printed]).toEqual([[], []])
  })

  it('refuses a name that resolves to a private address, over the real https client', async () => {
    const resolver = resolverOf(['8.8.8.8', '127.0.0.1'])
    const { app } = await start({ makeResolver: () => resolver })
    expect(await codeAt(app, QUOTE)).toEqual([502, 'enclave_url_refused'])
    expect(resolver.resolve4).toHaveBeenCalledWith('enclave.example.com')
    expect(resolver.cancel).toHaveBeenCalled()
    expect(await codeAt((await start({ makeResolver: () => resolverOf(new Error('none')) })).app, QUOTE)).toEqual([502, 'enclave_failed'])
  })

  it('cancels a name lookup at the time limit and when the caller leaves', async () => {
    const hang = vi.fn(async () => await new Promise<string[]>(() => {}))
    const cancel = vi.fn()
    const { app } = await start({ makeResolver: () => ({ resolve4: hang, resolve6: hang, cancel }) })
    const leave = new AbortController()
    const reply = get(app, SIGNATURE, { signal: leave.signal }).catch(error => error.name)
    await vi.waitFor(() => expect(hang).toHaveBeenCalled())
    expect(cancel).not.toHaveBeenCalled()
    leave.abort()
    expect(await reply).toBe('AbortError')
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1))

    shortLimits()
    expect(await codeAt(app, SIGNATURE)).toEqual([504, 'enclave_timeout'])
    expect(cancel).toHaveBeenCalledTimes(2)
  })

  it('serves Venice at once while enclave names hang', async () => {
    const silent = createSocket('udp4')
    await new Promise<void>(resolve => silent.bind(0, '127.0.0.1', resolve))
    cleanups.push(() => silent.close())
    let asked = 0
    silent.on('message', () => asked++)
    const venice = await startStub(answerAsVenice)
    cleanups.push(venice.stop)
    const makeResolver = () => {
      const resolver = new Resolver()
      resolver.setServers([`127.0.0.1:${(silent.address() as AddressInfo).port}`])
      return resolver
    }
    const { app } = await start({ makeResolver }, { veniceBaseUrl: venice.url.replace('127.0.0.1', 'localhost') })
    const leave = new AbortController()
    const waiting = Array.from({ length: 8 }, async () => await get(app, SIGNATURE, { signal: leave.signal }).catch(error => error.name))
    await vi.waitFor(() => expect(asked).toBeGreaterThanOrEqual(16))
    const started = performance.now()
    expect((await get(app, '/api/v1/venice/models')).status).toBe(200)
    expect(performance.now() - started).toBeLessThan(1000)
    leave.abort()
    expect(await Promise.all(waiting)).toEqual(Array(8).fill('AbortError'))
  })
})
