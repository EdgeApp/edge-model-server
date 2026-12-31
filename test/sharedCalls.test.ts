import { expect, it, vi } from 'vitest'

import { SharedCalls } from '../src/sharedCalls.js'

/** A call that finishes when told to, and records its signals. */
function manual() {
  const signals: AbortSignal[] = []
  const finish: Array<(result: string) => void> = []
  const call = vi.fn(async (signal: AbortSignal) => {
    signals.push(signal)
    return await new Promise<string>((resolve, reject) => {
      finish.push(resolve)
      signal.addEventListener('abort', () => reject(signal.reason))
    })
  })
  return { call, signals, finish }
}

it('gives everyone who asks for a key at once the one result, and makes a call per key', async () => {
  const shared = new SharedCalls<string>()
  const { call, finish } = manual()
  const asked = Promise.all(Array.from({ length: 20 }, async () => await shared.get('a', call)))
  const other = shared.get('b', call)
  await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(2))
  finish[0]?.('A')
  finish[1]?.('B')
  expect(new Set(await asked)).toEqual(new Set(['A']))
  expect(await other).toBe('B')
  // Nothing is kept unless `keep` says so.
  void shared.get('a', call)
  await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(3))
  finish[2]?.('A')
})

it('cancels the call only when the last caller leaves, and starts afresh for the next one', async () => {
  const shared = new SharedCalls<string>()
  const { call, signals, finish } = manual()
  const [one, two] = [new AbortController(), new AbortController()]
  const first = shared.get('a', call, one.signal)
  const second = shared.get('a', call, two.signal)
  await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(1))

  one.abort()
  await expect(first).rejects.toThrow('aborted')
  expect(signals[0]?.aborted).toBe(false)
  two.abort()
  const third = shared.get('a', call, new AbortController().signal)
  await expect(second).rejects.toThrow('aborted')
  expect(signals[0]?.aborted).toBe(true)

  await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(2))
  // The cancelled call has ended by now, and must not have taken the new one's place.
  const fourth = shared.get('a', call, new AbortController().signal)
  finish[1]?.('A')
  expect(await Promise.all([third, fourth])).toEqual(['A', 'A'])
  expect(call).toHaveBeenCalledTimes(2)
  await expect(shared.get('a', call, AbortSignal.abort())).rejects.toThrow('aborted')
})

it('keeps the call alive for a caller that joined without a signal', async () => {
  const shared = new SharedCalls<string>()
  const { call, signals, finish } = manual()
  const leaver = new AbortController()
  const left = shared.get('a', call, leaver.signal)
  const stays = shared.get('a', call)
  await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(1))
  leaver.abort()
  await expect(left).rejects.toThrow('aborted')
  expect(signals[0]?.aborted).toBe(false)
  finish[0]?.('A')
  expect(await stays).toBe('A')
})

it('keeps a result for its time and no longer', async () => {
  let now = 1000
  const shared = new SharedCalls<string>({ keep: () => ({ ms: 100 }), now: () => now })
  const call = vi.fn(async () => 'A')
  await shared.get('a', call)
  now += 99
  await shared.get('a', call)
  expect(call).toHaveBeenCalledTimes(1)
  now += 1
  await shared.get('a', call)
  expect(call).toHaveBeenCalledTimes(2)
  // A clock set back does not stretch the time.
  now -= 5000
  await shared.get('a', call)
  expect(call).toHaveBeenCalledTimes(3)
})

it('drops the oldest counted result past the limit, and no uncounted one', async () => {
  const shared = new SharedCalls<string>({ keep: result => ({ ms: 100, counted: result !== 'good' }), maxKept: 2, now: () => 0 })
  const call = vi.fn(async () => 'bad')
  await shared.get('good', async () => 'good')
  for (const key of ['a', 'b', 'c']) await shared.get(key, call)
  expect(call).toHaveBeenCalledTimes(3)
  const unused = vi.fn(async () => 'unused')
  expect(await Promise.all(['good', 'b', 'c'].map(async key => await shared.get(key, unused)))).toEqual(['good', 'bad', 'bad'])
  expect(unused).not.toHaveBeenCalled()
  await shared.get('a', call)
  expect(call).toHaveBeenCalledTimes(4)
})

it('gives a failure to everyone waiting and does not keep it', async () => {
  const shared = new SharedCalls<string>({ keep: () => ({ ms: 100 }) })
  const call = vi.fn(async (): Promise<string> => {
    throw new Error('down')
  })
  const results = await Promise.allSettled([shared.get('a', call), shared.get('a', call, new AbortController().signal)])
  expect(results.map(result => result.status)).toEqual(['rejected', 'rejected'])
  expect(call).toHaveBeenCalledTimes(1)
  await expect(shared.get('a', call)).rejects.toThrow('down')
  expect(call).toHaveBeenCalledTimes(2)
})
