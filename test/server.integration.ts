import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { answerAsVenice, rawConfig, PRIVATE_HEADERS, readPieces, sign, startStub, type Stub } from './helpers.js'

const ENTRY = fileURLToPath(new URL('../lib/index.js', import.meta.url))

let venice: Stub
beforeAll(async () => {
  venice = await startStub(answerAsVenice)
})
afterAll(async () => {
  await venice.stop()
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
    expect(venice.seen.map(({ url, body, headers }) => [url, body, headers.authorization])).toEqual([['/api/v1/chat/completions', body, 'Bearer VENICE-SERVER-KEY']])
    expect(JSON.stringify(venice.seen[0]?.headers)).not.toMatch(/203\.0\.113\.7|session=1/)

    expect((await send('/api/v1/chat/completions')).status).toBe(404)
    expect((await fetch(`${app.origin}/api/v1/venice/models`)).status).toBe(401)
    expect(venice.seen.length).toBe(1)
    expect(await app.stop()).toBe(0)
  })
})
