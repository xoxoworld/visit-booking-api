import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    // Tests share one database when TEST_DATABASE_URL points at a real Postgres.
    fileParallelism: false,
  },
});
