# edge-model-server

A signed way to Venice's API for Edge apps. A caller signs each request with
an Edge API key; the server checks the signature and calls Venice with its own
key. Venice's end-to-end encryption passes through untouched: the server sees
only ciphertext for encrypted chats.

Venice is at `/api/v1/venice/<path>`. Any other path under `/api/v1` is a
`404`.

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

`/api/v1/venice/<path>` is Venice's `/api/v1/<path>`. A request goes to
`${veniceBaseUrl}/api/v1/<path>` with the same method, query and body, and with
`Authorization: Bearer <veniceApiKey>`. Venice's answer streams back as it
arrives, so server-sent events work. A caller that disconnects cancels the
request to Venice; Venice not answering is a `502`. A path that would leave
Venice's `/api/v1` is a `404`.

**Headers.** The server forwards only the headers Venice needs: `Accept`,
`Content-Type`, `Idempotency-Key`, `X-Venice-Model-Id`,
`X-Venice-Responses-Mode`, `X-Venice-Unknown-Parameters` and, for encrypted
chats, `X-Venice-TEE-Client-Pub-Key`, `X-Venice-TEE-Model-Pub-Key`,
`X-Venice-TEE-Signing-Algo` and `X-Venice-TEE-E2EE-Version`, or Venice's other
names for these four, `X-Client-Pub-Key`, `X-Model-Pub-Key`, `X-Signing-Algo`
and `X-Encryption-Version`; and `X-Encrypt-All-Fields`.

`GET /` answers `{ "name": "edge-model-server", "version" }` without a
signature.

## Config

There is no database. `config.json` (gitignored; see `config.sample.json`),
or the file `EDGE_MODEL_SERVER_CONFIG` names, holds:

| Field | Default | |
| --- | --- | --- |
| `httpHost` | `127.0.0.1` | |
| `httpPort` | `8018` | |
| `veniceBaseUrl` | `https://api.venice.ai` | |
| `veniceApiKey` | required | the server's Venice key |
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
