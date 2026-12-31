import type { ClientRequest, IncomingMessage } from 'node:http'
import { request as httpsRequest, type RequestOptions } from 'node:https'
import { Resolver } from 'node:dns/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { BlockList, isIP, type LookupFunction } from 'node:net'

import type { ServerConfig } from './config.js'
import type { Fetch } from './proxy.js'
import { SharedCalls } from './sharedCalls.js'
import { ZeroGError, type ZeroGErrorCode } from './zeroGError.js'

export type EnclaveRequest = (url: string, options: RequestOptions, callback: (res: IncomingMessage) => void) => ClientRequest

export interface EnclaveResolver {
  resolve4: (host: string) => Promise<string[]>
  resolve6: (host: string) => Promise<string[]>
  cancel: () => void
}

export interface EnclaveOptions {
  fetch?: Fetch
  now?: () => number
  enclaveRequest?: EnclaveRequest
  makeResolver?: () => EnclaveResolver
}

const CHAIN_TIMEOUT_MS = 5000
const MAX_CHAIN_CALLS = 32
const SERVICE_KEPT_MS = 60_000
const REFUSAL_KEPT_MS = 10_000
const MAX_REFUSALS_KEPT = 1000

/** How long a lookup waits for the other family once one has answered: longer for IPv4, which more hosts can reach. */
const WAIT_FOR_V6_MS = 200
const WAIT_FOR_V4_MS = 3000

const QUOTE_LIMITS = { ms: 15_000, bytes: 1024 * 1024 }
const SIGNATURE_LIMITS = { ms: 10_000, bytes: 64 * 1024 }

/** `getService(address)` on 0G's serving registry. */
const GET_SERVICE = '0x15a52302'
/** JSON-RPC's `execution reverted`, which is how the registry says it has no such service. */
const REVERTED = 3

/** What the chain says about one address. A refusal is a result too, so that it can be kept. */
type Service = { url: string } | { refused: ZeroGErrorCode; cause?: unknown }

/**
 * The service in a `getService` reply: one offset, then a struct whose word 0
 * is the provider, word 2 the URL's offset and word 10 the owner's
 * acknowledgement of the enclave's signer. Throws when the reply is not that.
 */
export function decodeService(reply: unknown, address: string): { url: string; acknowledged: boolean } {
  if (typeof reply !== 'string' || !/^0x(?:[0-9a-fA-F]{64})+$/.test(reply)) throw new TypeError('Expected 32-byte words')
  const data = Buffer.from(reply.slice(2), 'hex')
  const word = (at: number): bigint => {
    if (at + 32 > data.length) throw new RangeError('The reply is cut short')
    return BigInt(`0x${data.toString('hex', at, at + 32)}`)
  }
  /** A word that counts bytes inside the reply. */
  const size = (at: number): number => {
    const value = word(at)
    if (value > BigInt(data.length)) throw new RangeError('An offset or length is outside the reply')
    return Number(value)
  }

  const struct = size(0)
  if (struct !== 32) throw new RangeError('Expected the struct right after its offset')
  if (word(struct) !== BigInt(address)) throw new RangeError('The reply is about another provider')
  const text = struct + size(struct + 2 * 32)
  const end = text + 32 + size(text)
  if (end > data.length) throw new RangeError('The URL is cut short')
  return { url: data.toString('utf8', text + 32, end), acknowledged: word(struct + 10 * 32) === 1n }
}

/** The origin of a registered URL, or undefined for one the server must not call: anybody can register any text. */
export function enclaveOrigin(registered: string): string | undefined {
  const url = URL.parse(registered)
  if (url == null) return undefined
  const host = url.hostname.replace(/^\[|\]$|\.$/g, '')
  const allowed =
    url.protocol === 'https:' &&
    url.port === '' &&
    url.username === '' &&
    url.password === '' &&
    isIP(host) === 0 &&
    host !== 'localhost' &&
    !host.endsWith('.localhost') &&
    /^\/(?:v1\/?)?$/.test(url.pathname) &&
    url.search === '' &&
    url.hash === ''
  return allowed ? url.origin : undefined
}

function blockList(family: 'ipv4' | 'ipv6', subnets: string[]): BlockList {
  const list = new BlockList()
  for (const subnet of subnets) {
    const [net, prefix] = subnet.split('/') as [string, string]
    list.addSubnet(net, Number(prefix), family)
  }
  return list
}

const NOT_PUBLIC_V4 = blockList('ipv4', [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.88.99.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/4',
  '240.0.0.0/4'
])
/** Global unicast. IPv4-mapped, NAT64, private and link-local forms are all outside it. */
const GLOBAL_V6 = blockList('ipv6', ['2000::/3'])
const NOT_PUBLIC_V6 = blockList('ipv6', ['2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20'])

export function isPublicAddress(address: string): boolean {
  if (isIP(address) === 4) return !NOT_PUBLIC_V4.check(address, 'ipv4')
  return isIP(address) === 6 && GLOBAL_V6.check(address, 'ipv6') && !NOT_PUBLIC_V6.check(address, 'ipv6')
}

/**
 * A connection's own name lookup, which fails when any address found is not
 * public. The connection uses the very addresses checked, so a name cannot
 * resolve differently in between. The resolver works on sockets: `dns.lookup`
 * would let a hung name hold a thread that every other connection needs.
 */
export function publicLookup(resolver: EnclaveResolver): LookupFunction {
  const resolve = async (host: string): Promise<Array<{ address: string; family: number }>> => {
    const addresses: string[] = []
    const queries = [resolver.resolve4(host), resolver.resolve6(host)].map(async query => {
      const found = await query
      if (found.length === 0) throw new Error('No addresses')
      addresses.push(...found)
    })
    await Promise.any(queries).catch((error: AggregateError) => {
      throw new ZeroGError('enclave_failed', { cause: error.errors[0] })
    })
    // Some name servers never answer for the family they lack.
    const wait = addresses.some(address => isIP(address) === 4) ? WAIT_FOR_V6_MS : WAIT_FOR_V4_MS
    await Promise.race([Promise.allSettled(queries), delay(wait, undefined, { ref: false })])
    if (!addresses.every(isPublicAddress)) throw new ZeroGError('enclave_url_refused')
    return addresses.map(address => ({ address, family: isIP(address) }))
  }
  return (host, options, callback) => {
    resolve(host).then(
      addresses => {
        const [first] = addresses
        if (options.all === true) callback(null, addresses)
        else callback(null, first?.address ?? '', first?.family)
      },
      (error: Error) => callback(error, '')
    )
  }
}

/** An enclave's quote as it sent it, and the enclave's signature over those bytes. */
export interface Quote {
  body: Buffer
  signature?: string
}

/** Fetches public proofs from the enclaves registered on 0G's chain, telling them nothing about the caller. */
export class Enclaves {
  readonly #config: ServerConfig
  readonly #fetch: Fetch
  readonly #request: EnclaveRequest
  readonly #makeResolver: () => EnclaveResolver
  readonly #services: SharedCalls<Service>
  /** Never kept once finished: an enclave's key changes when it restarts. */
  readonly #quotes = new SharedCalls<Quote>()
  #chainCalls = 0
  /** Addresses found acknowledged before. Few, as the registry's owner acknowledges each. */
  readonly #known = new Set<string>()

  constructor(config: ServerConfig, options: EnclaveOptions = {}) {
    this.#config = config
    this.#fetch = options.fetch ?? fetch
    this.#request = options.enclaveRequest ?? httpsRequest
    this.#makeResolver = options.makeResolver ?? (() => new Resolver())
    this.#services = new SharedCalls({
      keep: service => {
        if ('url' in service) return { ms: SERVICE_KEPT_MS }
        // Counted, so that made-up addresses push out each other and no real enclave.
        return { ms: service.refused === 'chain_busy' ? 0 : REFUSAL_KEPT_MS, counted: true }
      },
      maxKept: MAX_REFUSALS_KEPT,
      now: options.now
    })
  }

  /** The enclave's hardware quote. Callers who ask while one is on its way share it. */
  async quote(address: string, signal: AbortSignal): Promise<Quote> {
    const origin = await this.#origin(address)
    return await this.#quotes.get(
      `${address} ${origin}`,
      async callSignal => {
        const { status, headers, body } = await this.#get(`${origin}/v1/quote?legacy=false`, QUOTE_LIMITS, callSignal)
        if (status !== 200) throw new ZeroGError('enclave_failed')
        const signature = headers['zg-quote-signature']
        return { body, signature: typeof signature === 'string' && /^0x[0-9a-fA-F]{1,512}$/.test(signature) ? signature : undefined }
      },
      signal
    )
  }

  /** The enclave's signature over one chat's request and reply. */
  async signature(address: string, id: string, signal: AbortSignal): Promise<Buffer> {
    const origin = await this.#origin(address)
    const { status, body } = await this.#get(`${origin}/v1/proxy/signature/${id}`, SIGNATURE_LIMITS, signal)
    if (status !== 200) throw new ZeroGError(status === 404 ? 'signature_not_found' : 'enclave_failed')
    return body
  }

  async #origin(address: string): Promise<string> {
    const service = await this.#services.get(address, async () => await this.#findService(address))
    if ('refused' in service) throw new ZeroGError(service.refused, { cause: service.cause })
    const origin = enclaveOrigin(service.url)
    if (origin == null) throw new ZeroGError('enclave_url_refused')
    return origin
  }

  async #findService(address: string): Promise<Service> {
    // Made-up addresses can fill the limit, and must not shut out the real enclaves.
    if (this.#chainCalls >= MAX_CHAIN_CALLS && !this.#known.has(address)) return { refused: 'chain_busy' }
    this.#chainCalls++
    try {
      const data = `${GET_SERVICE}${address.slice(2).padStart(64, '0')}`
      const res = await this.#fetch(this.#config.zeroGRpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: this.#config.zeroGContract, data }, 'latest'] }),
        redirect: 'error',
        signal: AbortSignal.timeout(CHAIN_TIMEOUT_MS)
      })
      if (!res.ok) {
        await res.body?.cancel().catch(() => {})
        return { refused: 'chain_unreachable' }
      }
      const { result, error } = (await res.json()) as { result?: unknown; error?: { code?: unknown } }
      if (error?.code === REVERTED) return { refused: 'enclave_not_registered' }
      const { url, acknowledged } = decodeService(result, address)
      if (!acknowledged) return { refused: 'enclave_not_registered' }
      this.#known.add(address)
      return { url }
    } catch (cause: unknown) {
      return { refused: 'chain_unreachable', cause }
    } finally {
      this.#chainCalls--
    }
  }

  /** One request to an enclave, its answer read whole within the limits. Only a 200's body is read. */
  async #get(url: string, limits: { ms: number; bytes: number }, signal: AbortSignal): Promise<{ status?: number; headers: IncomingMessage['headers']; body: Buffer }> {
    signal.throwIfAborted()
    const timeout = AbortSignal.timeout(limits.ms)
    const resolver = this.#makeResolver()
    const settled = new AbortController()
    let request: ClientRequest | undefined
    try {
      return await new Promise((resolve, reject) => {
        for (const stop of [timeout, signal]) stop.addEventListener('abort', () => reject(stop.reason), { signal: settled.signal })
        // A connection of its own, so that every request goes through the lookup's check.
        const options = { agent: false, headers: { accept: 'application/json' }, lookup: publicLookup(resolver) }
        request = this.#request(url, options, res => {
          const answer = (body: Buffer): void => resolve({ status: res.statusCode, headers: res.headers, body })
          res.on('error', reject)
          if (res.statusCode !== 200) {
            answer(Buffer.alloc(0))
            return
          }
          const chunks: Buffer[] = []
          let size = 0
          res.on('data', (chunk: Buffer) => {
            size += chunk.length
            if (size > limits.bytes) reject(new RangeError('The answer is too large'))
            else chunks.push(chunk)
          })
          res.on('end', () => answer(Buffer.concat(chunks)))
        })
        request.on('error', reject)
        request.end()
      })
    } catch (error: unknown) {
      if (signal.aborted || error instanceof ZeroGError) throw error
      throw new ZeroGError(timeout.aborted ? 'enclave_timeout' : 'enclave_failed', { cause: error })
    } finally {
      settled.abort()
      request?.destroy()
      resolver.cancel()
    }
  }
}
