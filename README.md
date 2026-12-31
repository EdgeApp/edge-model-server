# edge-model-server

One signed API to two providers of private AI models, for Edge apps. A caller
signs each request with an Edge API key; the server checks the signature and
calls the provider with its own key. Chats encrypted end to end pass through
untouched: the server sees only their ciphertext.

| Path | Provider | |
| --- | --- | --- |
| `/api/v1/0g/<path>` | [0G](https://0g.ai) | what a new caller should use; sealed chats only |
| `/api/v1/venice/<path>` | [Venice](https://venice.ai) | Venice's API |

Any other path under `/api/v1` is a `404`.

## Requests

Every request under `/api/v1` carries:

```
Authorization: HMAC <apiKey> <base64 HMAC-SHA256 signature>
X-Timestamp: <unix seconds>
```

The signature is over `${method}\n${pathAndQuery}\n${body}\n${timestamp}`,
where `pathAndQuery` is the request's path and query as sent (for example
`/api/v1/venice/tee/attestation?model=m&nonce=n`) and `body` is the raw request
body as UTF-8, empty when there is none. It is edge-info-server's scheme,
except that the body is the raw bytes rather than re-serialized JSON. The
timestamp must be within `timestampWindowSec` of the server's clock. Any
failure answers `401 {"error":"Unauthorized"}`, whatever the reason.

`GET /` answers `{ "name": "edge-model-server", "version" }` without a
signature.

## Venice

`/api/v1/venice/<path>` is Venice's `/api/v1/<path>`. A request goes to
`${veniceBaseUrl}/api/v1/<path>` with the same method, query and body, and with
`Authorization: Bearer <veniceApiKey>`. Venice's answer streams back as it
arrives, so server-sent events work. A caller that disconnects cancels the
request to Venice; Venice not answering, or redirecting, is a `502`. A path that would leave
Venice's `/api/v1` is a `404`.

**Headers.** The server forwards only the headers Venice needs: `Accept`,
`Content-Type`, `Idempotency-Key`, `X-Venice-Model-Id`,
`X-Venice-Responses-Mode`, `X-Venice-Unknown-Parameters` and, for encrypted
chats, `X-Venice-TEE-Client-Pub-Key`, `X-Venice-TEE-Model-Pub-Key`,
`X-Venice-TEE-Signing-Algo` and `X-Venice-TEE-E2EE-Version`, or Venice's other
names for these four, `X-Client-Pub-Key`, `X-Model-Pub-Key`, `X-Signing-Algo`
and `X-Encryption-Version`; and `X-Encrypt-All-Fields`.

The caller receives the headers it needs from Venice's answer: the body's
`Content-Type`, `Content-Disposition`, `Cache-Control`, `Vary` and
`X-Content-Type-Options`; `Retry-After` and Venice's rate-limit headers;
`X-Request-Id`, `X-Inference-Request-Id` and `Idempotent-Replayed`; the enclave
and encryption headers of an encrypted chat; and those that say how a request
was served, what is deprecated, which page of a list this is, and what an
image, audio or video result is. `RETURNED` in `src/proxy.ts` names each one.
The body arrives decoded, so its encoding and length are not Venice's.

## 0G

0G runs models inside hardware enclaves and takes chats sealed to an
enclave's key. The caller chooses the enclave, checks its proofs, encrypts and
decrypts; the server cannot, and never sees a prompt or an answer.

| Request | |
| --- | --- |
| `POST /api/v1/0g/chat/completions` | a sealed chat, whole or streamed |
| `POST /api/v1/0g/routing/preview` | which enclaves would serve a model, before anything is sealed |
| `GET /api/v1/0g/models` | the models |
| `GET /api/v1/0g/providers` | the chat enclaves |
| `GET /api/v1/0g/enclaves/<address>/quote` | an enclave's hardware quote |
| `GET /api/v1/0g/enclaves/<address>/proxy/signature/<id>` | its signature over one chat; `<id>` is the chat's `ZG-Res-Key` |

A query is ignored. A `HEAD` is served as its `GET`, without the body. Any
other path or method is a `404`.

**Sealed chats.** The body is an OpenAI-style chat whose private fields are
replaced by 0G's `_e2ee` envelope. It goes on byte for byte, because the seal
also authenticates what is readable. Beside `_e2ee`, only these may be
readable; a caller seals every other field, or the chat is refused with
`not_sealed` before anything is sent:

- `model`, `stream`, `stream_options` (`include_usage` only),
  `parallel_tool_calls`, `logprobs`, `reasoning_effort`;
- the numbers `max_tokens`, `max_completion_tokens`, `temperature`, `top_p`,
  `top_k`, `min_p`, `frequency_penalty`, `presence_penalty`,
  `repetition_penalty`, `seed`, `n`, `top_logprobs`.

`messages` must be among the envelope's `sealed_fields`, and `tools`,
`tool_choice`, `response_format`, `metadata`, `user` and `stop` are never
readable. This guards against mistakes: the server cannot tell what is inside
the ciphertext, and it does not look for a repeated JSON key.

**Routing previews** are not encrypted, so the server builds the one it sends
from `model`, `service_type` (`chatbot`), `api_format` (`openai`), `tools`
(only `[{"type":"function","function":{"name":"_"}}]`), `tool_choice`
(`auto`, `none` or `required`), `max_tokens` and `reasoning_effort`. Give the
last two as the chat will, since 0G orders the enclaves by them. Anything else
is `invalid_preview`.

**Headers.** 0G receives `Content-Type`, `Accept`, `X-0G-Provider-Address`,
`X-0G-Provider-Identity` and `X-0G-Provider-Trust-Mode` from the caller, and
nothing else: no IP address, cookie or user agent. The server turns provider
fallbacks off, as only the enclave a chat is sealed to can open it. The caller
receives `Content-Type`, `Cache-Control`, `Retry-After`, `X-Request-Id` and
`ZG-Res-Key`.

**Lists** are shared by all callers and can be 60 seconds old. After a
failure, a list is asked for again in 10 seconds.

**Enclave proofs** come from the enclave itself, unchanged, through this
server so that the enclave never learns the caller's IP address. The server
looks the address up in `zeroGContract` on 0G's chain, and calls the URL
registered there only when the registry's owner has acknowledged the enclave's
signer, the URL is plain `https` on port 443, and its host name resolves to
public addresses alone. It sends the enclave no key and nothing of the
caller's.

- A quote has 15 seconds and 1 MiB. It returns with the enclave's
  `ZG-Quote-Signature` header, its signature over the whole body, which a
  caller needs to trust anything the hardware quote itself does not cover.
  Quotes are not kept, but callers who ask at the same time share one.
- A signature has 10 seconds and 64 KiB. It can take a moment to appear after
  the reply; ask again after `signature_not_found`.
- A chain lookup has 5 seconds, and is kept for 60 seconds, or 10 when it
  found no enclave or failed. At most 32 are open at once, not
  counting enclaves found before.

The server checks none of these proofs, and a caller must not take its word
for who the enclave is: verify the quote, and read the enclave's signer from
the chain directly.

**Time limit.** A chat whose reply headers take more than 300 seconds ends in
`router_timeout`; 0G may still finish and charge it, so do not simply retry.
The same goes for `router_broke_off`.
Stream long answers, whose headers come at once. A caller that sends a long
chat unstreamed needs a limit of its own above 300 seconds to receive that
error.

**Errors.** 0G's own answers pass through, `409 e2ee_key_mismatch` and
`429 model_overloaded` included. The server's have the same shape,
`{ "error": { "message", "type", "code" } }`, except the `401` for a bad
request signature:

| Status | `code` | |
| --- | --- | --- |
| 400 | `not_sealed` | the chat is not a sealed envelope, or has another readable field |
| 400 | `invalid_preview` | the preview has another field or value |
| 400 | `invalid_enclave`, `invalid_signature_id` | not an address; not an id |
| 400, 415 | `invalid_request` | the request could not be read |
| 404 | `not_found` | no such path or method |
| 404 | `enclave_not_registered` | the chain has no such enclave, or its signer is not acknowledged |
| 404 | `signature_not_found` | the enclave has no such signature, or not yet |
| 413 | `body_too_large` | the body is over `maxBodyBytes` |
| 500 | `internal` | the server failed |
| 502 | `router_unreachable` | the server could not reach 0G, or 0G answered with a redirect |
| 502 | `router_broke_off` | the connection to 0G ended before an answer; a chat may still be charged |
| 502 | `router_refused_key` | 0G refused the server's key |
| 502 | `chain_unreachable` | 0G's chain gave no usable answer |
| 502 | `enclave_url_refused` | the registered URL, or an address it resolves to, is not one the server calls |
| 502 | `enclave_failed` | the enclave gave no usable answer |
| 503 | `chain_busy` | too many chain lookups are open; try again |
| 503 | `zero_g_off` | the server has no 0G key |
| 504 | `router_timeout` | 0G did not answer in time |
| 504 | `enclave_timeout` | the enclave did not answer in time |

## Config

There is no database. `config.json` (gitignored; see `config.sample.json`),
or the file `EDGE_MODEL_SERVER_CONFIG` names, holds:

| Field | Default | |
| --- | --- | --- |
| `httpHost` | `127.0.0.1` | |
| `httpPort` | `8018` | |
| `veniceBaseUrl` | `https://api.venice.ai` | |
| `veniceApiKey` | required | the server's Venice key |
| `zeroGApiKey` | none | the server's 0G key; without one the 0G routes answer `503` |
| `zeroGBaseUrl` | `https://router-api-cloud.0g.ai` | 0G's router for sealed requests |
| `zeroGRpcUrl` | `https://evmrpc.0g.ai` | the JSON-RPC endpoint of 0G's chain |
| `zeroGContract` | `0x47340d900bdFec2BD393c626E12ea0656F938d84` | the enclave registry on that chain |
| `timestampWindowSec` | `300` | |
| `maxBodyBytes` | 25 MB | |
| `apiKeys` | required | name → `{ key, secret, enabled?, comment? }`; `secret` is hex, 1–32 bytes, as `edgeKey.json` holds it |

A key's name is a memo; the log names the key each request came from.

## Running

```bash
npm install
npm run build
npm start            # node lib/index.js
npm test             # vitest, 90% line coverage in every file
npm run test:integration   # builds, then runs the built server against local stubs
```
