import { defineConfig } from 'vitest/config'

// テストは Node.js 上で、node:sqlite による D1 互換（test/d1-shim.ts）を使って動かす。
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    testTimeout: 30_000,
  },
})
