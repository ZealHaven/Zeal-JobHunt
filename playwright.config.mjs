import { defineConfig } from '@playwright/test';
import { appUrl, testEnv } from './e2e/env.mjs';

// Smoke smoke, not the full e2e suite: the app is gated behind a session, so
// authenticated multi-persona flows live in scripts/auth-gate.mjs +
// tenant-gate.mjs. These tests prove the server boots, the gate responds, and
// an anonymous visit is handled (local sign-in or Zeal Account).
//
// The URL follows .env: PORT + JOBHUNT_APP are read the same way the server
// reads them, so a non-default port does not make the runner wait forever.
const APP = appUrl(testEnv());

export default defineConfig({
  testDir: './e2e',
  timeout: 30_000,
  fullyParallel: true,
  reporter: [['list']],
  use: {
    baseURL: APP,
    headless: true,
    ignoreHTTPSErrors: true,
    screenshot: { mode: 'on', fullPage: true },
  },
  webServer: {
    command: 'node --env-file-if-exists=.env server.js',
    url: `${APP}/api/health`,
    reuseExistingServer: true,
    timeout: 30_000,
  },
});
