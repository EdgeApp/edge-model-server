export interface Keep {
  /** How long the result answers later callers; 0 for not at all. */
  ms: number
  /** Whether it counts toward `maxKept`. */
  counted?: boolean
}

export interface SharedCallsOptions<T> {
  keep?: (result: T) => Keep
  /** How many counted results are kept at most; the oldest goes first. */
  maxKept?: number
  now?: () => number
}

interface OpenCall<T> {
  abort: AbortController
  /** Callers that have not left. One that joined without a signal never leaves. */
  callers: number
  result: Promise<T>
}

interface Kept<T> {
  result: T
  since: number
  ms: number
}

/** Answers that are the same for every caller: those who ask for one key at the same time share one call and its result. */
export class SharedCalls<T> {
  readonly #open = new Map<string, OpenCall<T>>()
  readonly #counted = new Map<string, Kept<T>>()
  readonly #uncounted = new Map<string, Kept<T>>()
  readonly #keep: (result: T) => Keep
  readonly #maxKept: number
  readonly #now: () => number

  constructor({ keep = () => ({ ms: 0 }), maxKept = Infinity, now = Date.now }: SharedCallsOptions<T> = {}) {
    this.#keep = keep
    this.#maxKept = maxKept
    this.#now = now
  }

  /**
   * The kept result for `key`, else the result of the call in progress, else
   * of a new `call`. When `signal` aborts, this caller's promise rejects;
   * `call`'s own signal aborts once every caller has left.
   */
  async get(key: string, call: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted()
    const kept = this.#find(key)
    if (kept != null) return kept.result

    const open = this.#open.get(key) ?? this.#start(key, call)
    open.callers++
    if (signal == null) return await open.result

    return await new Promise<T>((resolve, reject) => {
      const leave = (): void => {
        reject(signal.reason)
        if (--open.callers > 0) return
        this.#close(key, open)
        open.abort.abort()
      }
      signal.addEventListener('abort', leave, { once: true })
      open.result.then(resolve, reject).finally(() => signal.removeEventListener('abort', leave))
    })
  }

  #find(key: string): Kept<T> | undefined {
    for (const results of [this.#uncounted, this.#counted]) {
      const kept = results.get(key)
      if (kept == null) continue
      const age = this.#now() - kept.since
      if (age >= 0 && age < kept.ms) return kept
      results.delete(key)
    }
  }

  #start(key: string, call: (signal: AbortSignal) => Promise<T>): OpenCall<T> {
    const abort = new AbortController()
    const run = async (): Promise<T> => {
      try {
        const result = await call(abort.signal)
        if (this.#open.get(key) === open) this.#store(key, result)
        return result
      } finally {
        this.#close(key, open)
      }
    }
    const open: OpenCall<T> = { abort, callers: 0, result: Promise.resolve().then(run) }
    this.#open.set(key, open)
    return open
  }

  /** Takes a finished or cancelled call out of the way of the next one. */
  #close(key: string, open: OpenCall<T>): void {
    if (this.#open.get(key) === open) this.#open.delete(key)
  }

  #store(key: string, result: T): void {
    const { ms, counted = false } = this.#keep(result)
    if (ms <= 0) return
    const results = counted ? this.#counted : this.#uncounted
    results.set(key, { result, since: this.#now(), ms })
    if (this.#counted.size <= this.#maxKept) return
    for (const oldest of this.#counted.keys()) {
      this.#counted.delete(oldest)
      break
    }
  }
}
