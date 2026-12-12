import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 20_000,
    hookTimeout: 20_000,
    // Integration tests share one Postgres database and one Redis, so run files one at a time.
    fileParallelism: false,
  },
});
