import { defineConfig } from 'vitest/config'

/** Runs the built server (`lib/index.js`) in its own process; `npm run test:integration` builds it first. */
export default defineConfig({
  test: { include: ['test/server.integration.ts'], testTimeout: 30_000 }
})
