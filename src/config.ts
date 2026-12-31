import { readFileSync } from 'node:fs'

import { asBoolean, asNumber, asObject, asOptional, asString, type Cleaner } from 'cleaners'

/** An Edge API key's HMAC secret: hex, 1 to 32 bytes, as edgeKey.json holds it. */
export const asHexSecret: Cleaner<Uint8Array> = raw => {
  const text = asString(raw).replace(/^0x/i, '').trim()
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(text)) throw new TypeError('Expected an even-length hex secret')
  const bytes = Uint8Array.from(Buffer.from(text, 'hex'))
  if (bytes.length > 32) throw new TypeError('Expected a secret of at most 32 bytes')
  return bytes
}

/** One Edge API key a caller may sign with. */
export const asApiKeyEntry = asObject({
  /** The public id the caller presents in `Authorization: HMAC <key> …`. */
  key: asString,
  secret: asHexSecret,
  enabled: asOptional(asBoolean, true),
  comment: asOptional(asString)
})
export type ApiKeyEntry = ReturnType<typeof asApiKeyEntry>

/** `apiKeys`: name → key, where the name is a memo for the operator. */
const asApiKeys: Cleaner<Record<string, ApiKeyEntry>> = raw => {
  const entries = asObject(asApiKeyEntry)(raw)
  const seen = new Set<string>()
  for (const [name, entry] of Object.entries(entries)) {
    if (seen.has(entry.key)) throw new TypeError(`apiKeys.${name}: the key ${entry.key} is listed twice`)
    seen.add(entry.key)
  }
  return entries
}

/** An API key as an HTTP header carries it; empty counts as absent. The error does not quote it. */
const asOptionalKey: Cleaner<string | undefined> = raw => {
  if (raw == null || raw === '') return undefined
  const key = asString(raw)
  if (!/^[\x21-\x7e]+$/.test(key)) throw new TypeError('Expected a key with no space, line break or non-ASCII character')
  return key
}

/** An http or https URL. The error does not quote it, as it can hold a key. */
const asHttpUrl: Cleaner<URL> = raw => {
  const url = URL.parse(asString(raw))
  if (url == null || !/^https?:$/.test(url.protocol)) throw new TypeError('Expected an http or https URL')
  // `fetch` refuses them.
  if (url.username !== '' || url.password !== '') throw new TypeError('Expected a URL without credentials')
  return url
}

/** A server's origin, to which the server adds its own paths. */
const asOrigin: Cleaner<string> = raw => {
  const url = asHttpUrl(raw)
  if (url.href !== `${url.origin}/`) throw new TypeError('Expected a URL with no path or query')
  return url.origin
}

const asUrlText: Cleaner<string> = raw => {
  asHttpUrl(raw)
  return asString(raw).trim()
}

const asContractAddress: Cleaner<string> = raw => {
  const address = asString(raw)
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new TypeError('Expected 0x and 40 hex digits')
  return address
}

export const asServerConfig = asObject({
  httpHost: asOptional(asString, '127.0.0.1'),
  httpPort: asOptional(asNumber, 8018),
  /** Venice's origin; the request path (`/api/v1/…`) is appended to it. */
  veniceBaseUrl: asOptional(asUrlText, 'https://api.venice.ai'),
  /** The server's own Venice key, sent as `Authorization: Bearer`. */
  veniceApiKey: asString,
  /** The server's own 0G key, sent as `Authorization: Bearer`. Without it the 0G routes are off. */
  zeroGApiKey: asOptionalKey,
  /** 0G's router for sealed requests. */
  zeroGBaseUrl: asOptional(asOrigin, 'https://router-api-cloud.0g.ai'),
  /** The JSON-RPC endpoint of 0G's chain, where its enclaves are registered. */
  zeroGRpcUrl: asOptional(asUrlText, 'https://evmrpc.0g.ai'),
  /** The registry of 0G's enclaves on that chain. */
  zeroGContract: asOptional(asContractAddress, '0x47340d900bdFec2BD393c626E12ea0656F938d84'),
  /** How far a request's `X-Timestamp` may be from the server's clock. */
  timestampWindowSec: asOptional(asNumber, 300),
  maxBodyBytes: asOptional(asNumber, 25 * 1024 * 1024),
  apiKeys: asApiKeys
})
export type ServerConfig = ReturnType<typeof asServerConfig>

/** Reads and cleans the config file: `EDGE_MODEL_SERVER_CONFIG`, else `./config.json`. */
export function loadConfig(path: string = process.env.EDGE_MODEL_SERVER_CONFIG ?? 'config.json'): ServerConfig {
  const config = asServerConfig(JSON.parse(readFileSync(path, 'utf8')))
  if (config.veniceApiKey === '') throw new TypeError('veniceApiKey is empty')
  return config
}
