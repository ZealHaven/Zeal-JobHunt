import { defineConfig } from '@playwright/test';

// Smoke smoke, not the full e2e suite: the app is gated behind Zeal Account, so
// authenticated flows live in scripts/auth-gate.mjs + tenant-gate.mjs. These
// tests prove the server boots, the gate responds, and an anonymous visit is
// handed to Account.
const APP = process.env.JOBHUNT_APP || 'http://127.0.0.1:5101';

export default defineConfig({
  testDir: './e2e',
  timeout: 30_000,
  fullyParallel: true,
  reporter: [['list']],
  use: { baseURL: APP, headless: true, ignoreHTTPSErrors: true },
  webServer: {
    command: 'node --env-file-if-exists=.env server.js',
    url: 'http://127.0.0.1:5101/api/health',
    reuseExistingServer: true,
    timeout: 30_000,
  },
});
