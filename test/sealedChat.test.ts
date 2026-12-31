import { describe, expect, it } from 'vitest'

import { checkSealedChat, readPreview } from '../src/sealedChat.js'
import { ENVELOPE, PLACEHOLDER_TOOL, sealedChat } from './helpers.js'

const bytes = (value: unknown): Uint8Array => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value))
const accepts = (value: unknown): boolean => checkSealedChat(bytes(value))

const READABLE = {
  stream: true,
  parallel_tool_calls: false,
  logprobs: true,
  stream_options: { include_usage: true },
  max_tokens: 2000,
  max_completion_tokens: 2000,
  temperature: 0.7,
  top_p: 1,
  top_k: 40,
  min_p: 0,
  frequency_penalty: 0,
  presence_penalty: 0,
  repetition_penalty: 1,
  seed: 7,
  n: 1,
  top_logprobs: 2,
  reasoning_effort: 'high'
}

describe('checkSealedChat', () => {
  it('accepts the smallest envelope and one with every readable field', () => {
    expect(accepts(sealedChat())).toBe(true)
    expect(accepts(sealedChat(READABLE))).toBe(true)
    const { unbound_fields: _, ...bound } = ENVELOPE
    expect(accepts(sealedChat({ _e2ee: bound }))).toBe(true)
  })

  it('refuses a body that is not a JSON object in UTF-8', () => {
    for (const body of ['', 'not json', '[]', 'null', '"text"', '{"model":']) expect(accepts(body)).toBe(false)
    // A second, valid model replaces the first, so only the decoder can object.
    const start = (model: string | Buffer) => Buffer.concat([Buffer.from('{"model":"'), Buffer.from(model), Buffer.from('",'), bytes(sealedChat()).subarray(1)])
    expect(checkSealedChat(start('m'))).toBe(true)
    const invalid = start(Buffer.from([0xff]))
    expect(checkSealedChat(invalid)).toBe(false)
  })

  it.each([
    ['no envelope', { _e2ee: undefined }],
    ['an envelope that is no object', { _e2ee: 'x' }],
    ['no model', { model: undefined }],
    ['an empty ciphertext', { _e2ee: { ...ENVELOPE, ciphertext: '' } }],
    ['a ciphertext with text in it', { _e2ee: { ...ENVELOPE, ciphertext: 'what is my balance' } }],
    ['a padded ciphertext', { _e2ee: { ...ENVELOPE, ciphertext: 'AAA=' } }],
    ['no ciphertext', { _e2ee: { ...ENVELOPE, ciphertext: undefined } }],
    ['no enc', { _e2ee: { ...ENVELOPE, enc: undefined } }],
    ['version 2', { _e2ee: { ...ENVELOPE, v: 2 } }],
    ['a long key_id', { _e2ee: { ...ENVELOPE, key_id: 'a'.repeat(65) } }],
    ['an unknown envelope key', { _e2ee: { ...ENVELOPE, note: 'x' } }],
    ['messages not sealed', { _e2ee: { ...ENVELOPE, sealed_fields: ['tools'] } }],
    ['sealed_fields that is no array', { _e2ee: { ...ENVELOPE, sealed_fields: 'messages' } }],
    ['a sentence in sealed_fields', { _e2ee: { ...ENVELOPE, sealed_fields: ['messages', 'some text'] } }],
    ['another unbound field', { _e2ee: { ...ENVELOPE, unbound_fields: ['model', 'stream'] } }],
    ['a sentence as model', { model: 'tell me a secret' }],
    ['a sentence as reasoning_effort', { reasoning_effort: 'think about this' }],
    ['another key in stream_options', { stream_options: { include_usage: true, note: 'x' } }],
    ['a string for a number', { max_tokens: '2000' }],
    ['a string for a boolean', { stream: 'true' }]
  ])('refuses %s', (_name, overrides) => {
    expect(accepts(sealedChat(overrides))).toBe(false)
  })

  it.each([
    'messages',
    'tools',
    'tool_choice',
    'response_format',
    'metadata',
    'user',
    'prompt_cache_key',
    'stop',
    'logit_bias',
    'chat_template_kwargs',
    'Messages',
    'something_new',
    'constructor'
  ])('refuses a readable %s', name => {
    for (const value of ['x', [], {}, null, 1, true]) expect(accepts(sealedChat({ [name]: value }))).toBe(false)
  })

  it('refuses a __proto__ field', () => {
    expect(accepts(JSON.stringify(sealedChat()).replace('{', '{"__proto__":{"messages":[]},'))).toBe(false)
  })
})

describe('readPreview', () => {
  it('builds the full and the smallest form', () => {
    expect(readPreview(bytes({ model: 'glm-5.3' }))).toEqual({ model: 'glm-5.3', service_type: 'chatbot', api_format: 'openai' })
    const full = { model: 'glm-5.3', service_type: 'chatbot', api_format: 'openai', tools: [PLACEHOLDER_TOOL], tool_choice: 'auto', max_tokens: 2000, reasoning_effort: 'low' }
    expect(readPreview(bytes(full))).toEqual(full)
  })

  it.each([
    ['no model', { model: undefined }],
    ['a sentence as model', { model: 'a question' }],
    ['a real tool name', { tools: [{ type: 'function', function: { name: 'send_funds' } }] }],
    ['a second tool', { tools: [PLACEHOLDER_TOOL, PLACEHOLDER_TOOL] }],
    ['a tool description', { tools: [{ type: 'function', function: { name: '_', description: 'x' } }] }],
    ['null tools', { tools: null }],
    ['messages', { messages: [] }],
    ['an unknown field', { note: 'x' }],
    ['a named tool_choice', { tool_choice: { type: 'function', function: { name: '_' } } }],
    ['a string as max_tokens', { max_tokens: '1' }],
    ['a sentence as reasoning_effort', { reasoning_effort: 'think hard' }],
    ['another service_type', { service_type: 'text-to-image' }]
  ])('refuses %s', (_name, overrides) => {
    expect(readPreview(bytes({ model: 'glm-5.3', ...overrides }))).toBeUndefined()
  })
})
