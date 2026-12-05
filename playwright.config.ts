// Runs browser behavior checks against Vite, optionally adding an isolated real-backend workflow fixture.
import { defineConfig } from "@playwright/test";
const live = process.env.ZUSE_UI_LIVE === "1";
export default defineConfig({
  testDir: "test/ui",
  testMatch: live ? "live.spec.ts" : "workspace.spec.ts",
  fullyParallel: false,
  workers: 1,
  timeout: live ? 180000 : 30000,
  expect: { timeout: live ? 45000 : 8000 },
  reporter: "list",
  use: {
    baseURL: "http://127.0.0.1:5174",
    viewport: { width: 1440, height: 960 },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  webServer: [
    ...(live
      ? [
          {
            command: "npx tsx test/ui/server.ts",
            url: "http://127.0.0.1:3317/healthz",
            timeout: 90000,
            reuseExistingServer: false,
          },
        ]
      : []),
    {
      command: "npm run ui -- --port 5174",
      url: "http://127.0.0.1:5174",
      reuseExistingServer: false,
      env: {
        ZUSE_DEV_API_ORIGIN: live
          ? "http://127.0.0.1:3317"
          : "http://127.0.0.1:3001",
      },
    },
  ],
});
