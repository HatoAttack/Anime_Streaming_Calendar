import { defineConfig } from 'vitest/config'

// npm run bench 用。通常のテスト(npm test)には含めない
export default defineConfig({
  test: { include: ['bench/**/*.bench.ts'] },
})
