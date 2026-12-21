import { defineConfig } from "vitest/config";

// Coverage is enforced at 100% for the pure-logic files. Code.js is
// the Apps Script wiring (PropertiesService / UrlFetchApp /
// LockService globals) and aggregate.js predates this gate; both
// are exercised by their unit tests but not held to the threshold.
export default defineConfig({
  test: {
    coverage: {
      provider: "v8",
      reporter: ["text"],
      include: ["src/auth.js"],
      all: true,
      thresholds: {
        lines: 100,
        functions: 100,
        branches: 100,
        statements: 100,
      },
    },
  },
});
