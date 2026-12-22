import {
  defineConfig,
} from 'vitest/config';

/** Vitest defaults, longer timeouts on Windows, and an 80% line-coverage gate on the install-record code. */
export default defineConfig({
  test: {
    // File and process work can stall for seconds on Windows CI runners, past Vitest's 5 s and 10 s defaults.
    ...(process.platform === 'win32' && { testTimeout: 30_000, hookTimeout: 30_000 }),
    coverage: {
      provider: 'v8',
      include: [
        'src/records/**/*.ts'
      ],
      thresholds: {
        lines: 80
      }
    }
  }
});
