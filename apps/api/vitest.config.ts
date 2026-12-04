import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: ["./tests/globalSetup.ts"],
    fileParallelism: false, // suites share one Postgres test database
    testTimeout: 30000,
    hookTimeout: 60000,
    env: {
      NODE_ENV: "test",
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? "postgresql://postgres:postgres@localhost:5432/supplysphere_test",
      PLANNING_SERVICE_URL: process.env.TEST_PLANNING_URL ?? "http://127.0.0.1:8765",
      PLANNING_TIMEOUT_MS: "3000",
      REDIS_URL: "",
      LOG_LEVEL: "silent",
    },
    coverage: { provider: "v8", include: ["src/**/*.ts"], exclude: ["src/generated/**", "src/server.ts", "src/worker.ts"], reporter: ["text-summary", "json-summary"] },
  },
});
