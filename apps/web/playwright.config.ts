import { defineConfig } from "@playwright/test";

/**
 * E2E against a running stack (docker compose up, or the local dev servers) with fresh seed data:
 *   npm --prefix apps/api run seed && npm --prefix apps/web run e2e
 * Set PW_CHROME_PATH to use an installed Chrome instead of Playwright's bundled browser.
 */
export default defineConfig({
  testDir: "./e2e",
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: [["list"], ["html", { open: "never", outputFolder: "playwright-report" }]],
  use: {
    baseURL: process.env.E2E_BASE_URL ?? "http://localhost:3000",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    launchOptions: process.env.PW_CHROME_PATH ? { executablePath: process.env.PW_CHROME_PATH, args: ["--no-sandbox"] } : {},
  },
});
