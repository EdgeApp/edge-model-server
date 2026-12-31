import { isDeepStrictEqual } from 'node:util'

type Check = (value: unknown) => boolean

const matches =
  (pattern: RegExp): Check =>
  value =>
    typeof value === 'string' && pattern.test(value)
const isBoolean: Check = value => typeof value === 'boolean'
const isNumber: Check = value => typeof value === 'number'
const isBase64Url = matches(/^[A-Za-z0-9_-]+$/)
const isId = matches(/^[A-Za-z0-9_-]{1,64}$/)
const isFieldName = matches(/^[A-Za-z0-9_]{1,64}$/)
const isEffort = matches(/^[a-z]{1,16}$/)
const isModel = matches(/^[A-Za-z0-9._:/@-]{1,128}$/)

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value != null && !Array.isArray(value)
}

/** Whether every key of `value` is in `fields` and passes its check, and every key in `required` is there. */
function hasOnly(value: unknown, fields: Map<string, Check>, required: string[] = []): value is Record<string, unknown> {
  return (
    isObject(value) &&
    required.every(name => Object.hasOwn(value, name)) &&
    Object.entries(value).every(([name, field]) => fields.get(name)?.(field) === true)
  )
}

const ENVELOPE = new Map<string, Check>([
  ['v', value => value === 1],
  ['kem_id', isId],
  ['key_id', isId],
  ['signer_addr', isId],
  ['client_eph_pub', isBase64Url],
  ['enc', isBase64Url],
  ['sealed_fields', value => Array.isArray(value) && value.every(isFieldName) && value.includes('messages')],
  ['unbound_fields', value => Array.isArray(value) && value.every(name => name === 'model')],
  ['ciphertext', isBase64Url]
])
const ENVELOPE_REQUIRED = [...ENVELOPE.keys()].filter(name => name !== 'unbound_fields')

const NUMBERS = [
  'max_tokens',
  'max_completion_tokens',
  'temperature',
  'top_p',
  'top_k',
  'min_p',
  'frequency_penalty',
  'presence_penalty',
  'repetition_penalty',
  'seed',
  'n',
  'top_logprobs'
]

/** The chat fields that may be readable. Any other, one 0G adds later included, must be sealed. */
const READABLE = new Map<string, Check>([
  ['_e2ee', value => hasOnly(value, ENVELOPE, ENVELOPE_REQUIRED)],
  ['model', isModel],
  ['stream', isBoolean],
  ['parallel_tool_calls', isBoolean],
  ['logprobs', isBoolean],
  ['stream_options', value => hasOnly(value, new Map([['include_usage', isBoolean]]))],
  ['reasoning_effort', isEffort],
  ...NUMBERS.map((name): [string, Check] => [name, isNumber])
])

/** The body as JSON, or undefined. The parser's error quotes its input, so it is dropped here. */
function parseJson(body: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body))
  } catch {
    return undefined
  }
}

/**
 * Whether a chat body is a sealed 0G envelope with nothing but routing and
 * sampling options readable. It keeps a caller from sending a prompt in the
 * clear by mistake; it cannot tell what the ciphertext holds.
 */
export function checkSealedChat(body: Uint8Array): boolean {
  return hasOnly(parseJson(body), READABLE, ['_e2ee', 'model'])
}

/** The one tool a preview may name: it asks for tool support and says nothing about the real tools. */
const PLACEHOLDER_TOOLS = [{ type: 'function', function: { name: '_' } }]

const PREVIEW = new Map<string, Check>([
  ['model', isModel],
  ['service_type', value => value === 'chatbot'],
  ['api_format', value => value === 'openai'],
  ['tools', value => isDeepStrictEqual(value, PLACEHOLDER_TOOLS)],
  ['tool_choice', value => value === 'auto' || value === 'none' || value === 'required'],
  ['max_tokens', isNumber],
  ['reasoning_effort', isEffort]
])

/** The routing preview to send for a caller's, built from its checked values, or undefined when it holds anything else. */
export function readPreview(body: Uint8Array): Record<string, unknown> | undefined {
  const sent = parseJson(body)
  if (!hasOnly(sent, PREVIEW, ['model'])) return undefined
  return {
    model: sent.model,
    service_type: 'chatbot',
    api_format: 'openai',
    ...(sent.tools == null ? {} : { tools: PLACEHOLDER_TOOLS }),
    ...(sent.tool_choice == null ? {} : { tool_choice: sent.tool_choice }),
    // 0G orders the enclaves by these too, and a sealed chat may show both.
    ...(sent.max_tokens == null ? {} : { max_tokens: sent.max_tokens }),
    ...(sent.reasoning_effort == null ? {} : { reasoning_effort: sent.reasoning_effort })
  }
}
