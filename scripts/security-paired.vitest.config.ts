import { defineConfig } from 'vitest/config'

/**
 * The repo's vitest config only collects tests under src/, tests/ and server/. This one runs the paired-attack
 * suite's own test (scripts/security-paired.test.ts):
 *
 *   npx vitest run -c scripts/security-paired.vitest.config.ts
 */
export default defineConfig({
  test: {
    include: ['scripts/security-paired.test.ts'],
    environment: 'node',
    testTimeout: 60_000,
  },
})
