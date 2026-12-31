/** The errors the server itself makes on the 0G routes: code → status and message. No message quotes the request or an upstream. */
const ERRORS = {
  zero_g_off: [503, '0G is not configured on this server'],
  not_found: [404, 'No such 0G route'],
  body_too_large: [413, 'The request body is too large'],
  invalid_request: [400, 'The request could not be read'],
  internal: [500, 'The server failed to handle the request'],
  not_sealed: [
    400,
    'The chat must be a sealed 0G envelope: _e2ee with a ciphertext and "messages" among its sealed_fields. Only model, stream, stream_options, reasoning_effort and the numeric and boolean options the README lists may be readable; seal every other field'
  ],
  invalid_preview: [
    400,
    'A routing preview takes only model, service_type "chatbot", api_format "openai", the placeholder tool "_", tool_choice "auto", "none" or "required", max_tokens and reasoning_effort'
  ],
  invalid_enclave: [400, 'An enclave is named by its address: 0x and 40 hex digits'],
  invalid_signature_id: [400, 'A signature id is 1 to 64 letters, digits, _ or -'],
  router_unreachable: [502, '0G did not answer'],
  router_timeout: [504, '0G did not answer in time; a chat may still finish and be charged'],
  router_broke_off: [502, '0G broke off before it answered; a chat may still finish and be charged'],
  router_refused_key: [502, "0G refused the server's key"],
  enclave_not_registered: [404, "0G's chain has no such enclave, or has not acknowledged its signer"],
  chain_unreachable: [502, "0G's chain did not give a usable answer"],
  chain_busy: [503, 'Too many chain lookups are open; try again'],
  enclave_url_refused: [502, 'The enclave is registered at an address the server does not call'],
  signature_not_found: [404, 'The enclave has no such signature, or not yet; try again'],
  enclave_failed: [502, 'The enclave did not give a usable answer'],
  enclave_timeout: [504, 'The enclave did not answer in time']
} as const satisfies Record<string, readonly [status: number, message: string]>

export type ZeroGErrorCode = keyof typeof ERRORS

/** Answered in 0G's own shape, `{ error: { message, type, code } }`. */
export class ZeroGError extends Error {
  override readonly name = 'ZeroGError'
  readonly code: ZeroGErrorCode
  readonly status: number

  constructor(code: ZeroGErrorCode, options: { cause?: unknown; status?: number } = {}) {
    super(ERRORS[code][1], { cause: options.cause })
    this.code = code
    this.status = options.status ?? ERRORS[code][0]
  }

  toJSON(): { error: { message: string; type: string; code: string } } {
    return { error: { message: this.message, type: this.status < 500 ? 'invalid_request_error' : 'server_error', code: this.code } }
  }
}
