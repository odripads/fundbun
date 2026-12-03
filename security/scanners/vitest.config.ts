import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['scripts/security-scanners.test.ts'],
    environment: 'node',
    testTimeout: 20000,
  },
})
