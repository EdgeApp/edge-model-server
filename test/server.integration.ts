import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { answerAsRouter, answerFromChain, answerJson, encodeService, answerAsVenice, PRIVATE_HEADERS, rawConfig, readPieces, sealedChat, sign, startStub, ZERO_G_KEY, type Stub } from './helpers.js'

const ENTRY = fileURLToPath(new URL('../lib/index.js', import.meta.url))

let venice: Stub
let router: Stub
beforeAll(async () => {
  venice = await startStub(answerAsVenice)
  router = await startStub(answerAsRouter)
})
afterAll(async () => {
  await Promise.all([venice.stop(), router.stop()])
})

const children: ChildProcess[] = []
/** A test that fails before its `stop` must not leave its server running. */
afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL')
})

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  await new Promise(resolve => server.close(resolve))
  return port
}

/** Runs `node lib/index.js` on a free port with a temporary config; `output` is everything it has printed. */
async function startProcess(overrides: Record<string, unknown> = {}) {
  const httpPort = await freePort()
  const dir = mkdtempSync(join(tmpdir(), 'ems-'))
  const file = join(dir, 'config.json')
  writeFileSync(file, JSON.stringify(rawConfig({ httpPort, veniceBaseUrl: venice.url, ...overrides })), { mode: 0o600 })
  const child = spawn(process.execPath, [ENTRY], { env: { ...process.env, EDGE_MODEL_SERVER_CONFIG: file }, stdio: ['ignore', 'pipe', 'pipe'] })
  children.push(child)
  const exited = new Promise<number | null>(resolve => child.once('exit', resolve))
  let output = ''
  const listening = new Promise<void>((resolve, reject) => {
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', chunk => {
        output += String(chunk)
        if (output.includes('edge-model-server on ')) resolve()
      })
    }
    void exited.then(code => reject(new Error(`exited with ${code}: ${output}`)))
  })
  await listening.finally(() => rmSync(dir, { recursive: true }))
  return {
    origin: `http://127.0.0.1:${httpPort}`,
    output: () => output,
    /** Sends SIGTERM and resolves with the exit code. */
    stop: async () => {
      child.kill('SIGTERM')
      return await exited
    }
  }
}

/** Signs at the real time, as the process uses the real clock. */
function signNow(method: string, path: string, body = '') {
  return sign(method, path, body, undefined, undefined, String(Math.floor(Date.now() / 1000)))
}

const STREAMED = 'data: {"n":1}\n\ndata: {"n":2}\n\ndata: [DONE]\n\n'

describe('the built server', () => {
  it('Venice chat', async () => {
    const app = await startProcess()
    expect(await (await fetch(`${app.origin}/`)).json()).toMatchObject({ name: 'edge-model-server' })

    const body = JSON.stringify({ model: 'm', stream: true, messages: [{ role: 'user', content: 'héllo' }] })
    const send = async (path: string) => await fetch(`${app.origin}${path}`, { method: 'POST', headers: { ...PRIVATE_HEADERS, ...signNow('POST', path, body), 'content-type': 'application/json' }, body })
    venice.seen.length = 0
    const res = await send('/api/v1/venice/chat/completions')
    const pieces = await readPieces(res)
    expect([res.status, pieces.join('')]).toEqual([200, STREAMED])
    expect(pieces.length).toBeGreaterThan(1)
    expect(['content-type', 'x-request-id', 'x-unheard-of'].map(name => res.headers.get(name))).toEqual(['text/event-stream', 'r1', null])
    expect(venice.seen.map(({ url, body, headers }) => [url, body, headers.authorization])).toEqual([['/api/v1/chat/completions', body, 'Bearer VENICE-SERVER-KEY']])
    expect(JSON.stringify(venice.seen[0]?.headers)).not.toMatch(/203\.0\.113\.7|session=1/)

    expect((await send('/api/v1/chat/completions')).status).toBe(404)
    expect((await fetch(`${app.origin}/api/v1/venice/models`)).status).toBe(401)
    expect(venice.seen.length).toBe(1)
    expect(await app.stop()).toBe(0)
  })

  it('sealed 0G chat', async () => {
    const app = await startProcess({ zeroGApiKey: ZERO_G_KEY, zeroGBaseUrl: router.url })
    expect(app.output()).toContain(`0G at ${router.url}`)
    router.seen.length = 0
    const path = '/api/v1/0g/chat/completions'
    for (const stream of [false, true]) {
      const body = JSON.stringify(sealedChat({ stream }), null, 1)
      const res = await fetch(`${app.origin}${path}`, { method: 'POST', headers: { ...PRIVATE_HEADERS, ...signNow('POST', path, body), 'content-type': 'application/json' }, body })
      const pieces = await readPieces(res)
      expect([res.status, res.headers.get('zg-res-key')]).toEqual([200, 'res-1'])
      if (stream) {
        expect(pieces.join('')).toBe(STREAMED)
        expect(pieces.length).toBeGreaterThan(1)
      } else expect(JSON.parse(pieces.join(''))).toHaveProperty('_e2ee')

      const seen = router.seen.at(-1)
      expect([seen?.body, seen?.headers.authorization]).toEqual([body, `Bearer ${ZERO_G_KEY}`])
      expect(JSON.stringify(seen?.headers)).not.toContain('203.0.113.7')
    }

    const preview = '/api/v1/0g/routing/preview'
    const body = '{"model":"glm-5.3"}'
    expect((await fetch(`${app.origin}${preview}`, { method: 'POST', headers: signNow('POST', preview, body), body })).status).toBe(200)
    for (const list of ['/api/v1/0g/models', '/api/v1/0g/providers']) expect((await fetch(`${app.origin}${list}`, { headers: signNow('GET', list) })).status).toBe(200)
    expect(router.seen.length).toBe(5)
    expect(app.output()).not.toContain(ZERO_G_KEY)
    expect(await app.stop()).toBe(0)
  })

  it('0G refusals', async () => {
    const prompt = 'my-private-prompt'
    const path = '/api/v1/0g/chat/completions'
    const post = async (origin: string, to: string, body: string) => {
      const res = await fetch(`${origin}${to}`, { method: 'POST', headers: signNow('POST', to, body), body })
      return { status: res.status, text: await res.text() }
    }
    const code = (text: string) => JSON.parse(text).error.code
    const unsealed = JSON.stringify({ model: 'glm-5.3', messages: [{ role: 'user', content: prompt }] })
    router.seen.length = 0

    const app = await startProcess({ zeroGApiKey: ZERO_G_KEY, zeroGBaseUrl: router.url, maxBodyBytes: 1000 })
    const refused = await post(app.origin, path, unsealed)
    expect([refused.status, code(refused.text)]).toEqual([400, 'not_sealed'])
    const account = await fetch(`${app.origin}/api/v1/0g/account`, { headers: signNow('GET', '/api/v1/0g/account') })
    expect(account.status).toBe(404)
    const large = await post(app.origin, path, JSON.stringify({ messages: prompt.repeat(100) }))
    expect([large.status, code(large.text)]).toEqual([413, 'body_too_large'])
    expect(large.text + app.output()).not.toMatch(/node_modules|\.js:\d/)
    expect(await app.stop()).toBe(0)

    const off = await startProcess()
    expect(off.output()).toContain('0G off')
    const none = await post(off.origin, path, unsealed)
    expect([none.status, code(none.text)]).toEqual([503, 'zero_g_off'])
    expect((await post(off.origin, '/api/v1/venice/chat/completions', unsealed)).status).toBe(200)
    expect(await off.stop()).toBe(0)

    expect(router.seen).toEqual([])
    for (const text of [refused.text, large.text, app.output(), off.output()]) {
      expect(text).not.toContain(prompt)
      expect(text).not.toContain(ZERO_G_KEY)
    }
  })
  it('enclave guards', async () => {
    const [local, unacknowledged, unregistered] = ['a', 'b', 'c'].map(digit => `0x${digit.repeat(40)}`) as [string, string, string]
    const services = {
      [local]: encodeService(local, 'https://localhost/'),
      [unacknowledged]: encodeService(unacknowledged, 'https://enclave.example.com', 0)
    }
    const chain = await startStub((request, res) => answerJson(res, 200, answerFromChain(services, request.body)))
    const app = await startProcess({ zeroGApiKey: ZERO_G_KEY, zeroGBaseUrl: router.url, zeroGRpcUrl: chain.url })
    for (const [address, status, code] of [
      [local, 502, 'enclave_url_refused'],
      [unacknowledged, 404, 'enclave_not_registered'],
      [unregistered, 404, 'enclave_not_registered']
    ] as const) {
      const path = `/api/v1/0g/enclaves/${address}/quote`
      const res = await fetch(`${app.origin}${path}`, { headers: { ...PRIVATE_HEADERS, ...signNow('GET', path) } })
      expect([address, res.status, (await res.json()).error.code]).toEqual([address, status, code])
    }
    expect(chain.seen.length).toBe(3)
    expect(JSON.stringify(chain.seen)).not.toMatch(/203\.0\.113\.7|ZEROG/)
    expect(await app.stop()).toBe(0)
    await chain.stop()
  })
})
