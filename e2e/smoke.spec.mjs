import { test, expect } from '@playwright/test';
import { localAuthEnabled } from './env.mjs';

test('health endpoint is open', async ({ request }) => {
  const res = await request.get('/api/health');
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({ ok: true });
});

test('anonymous API calls are rejected', async ({ request }) => {
  const res = await request.get('/api/vacancies');
  expect(res.status()).toBe(401);
});

test('app shell and ZDS tokens are served', async ({ request }) => {
  const shell = await request.get('/');
  expect(shell.status()).toBe(200);
  const html = await shell.text();
  expect(html).toContain('<title>JobHunt</title>');
  // Asset URLs must carry a content hash: Cloudflare caches .js/.css for hours,
  // and an unversioned URL lets it pair a fresh shell with a stale bundle.
  expect(html).toMatch(/\/app\.js\?v=[a-f0-9]+/);
  expect(html).toMatch(/\/style\.css\?v=[a-f0-9]+/);
  // The floating "Update log" window was folded into the in-page fetch panel.
  expect(html).not.toContain('id="fetchLog"');
  expect(html).not.toContain('Update log');

  const tokens = await request.get('/tokens.css');
  expect(tokens.status()).toBe(200);
  expect(await tokens.text()).toContain('--zeal-color-background');
});

test('settings shell exposes per-account AI providers', async ({ request }) => {
  const shell = await request.get('/');
  const html = await shell.text();
  expect(html).toContain('AI providers');
  expect(html).toContain('id="aiAddBtn"');
  expect(html).toContain('OpenCode account');
  expect(html).not.toContain('id="openCvTabBtn"');
  expect(html).not.toContain('opencode-go models');
});

test('an anonymous visit is signed in locally or handed to Zeal Account', async ({ page }) => {
  // The SPA loads, its first /api call 401s, and app.js sends the browser to
  // /auth/login. With OIDC that redirects to the Account issuer; in local
  // single-user mode it creates the session and returns to the app.
  await page.goto('/');
  if (localAuthEnabled()) {
    await expect(page.getByRole('button', { name: /Vacancies/i })).toBeVisible({ timeout: 20_000 });
    expect(page.url()).not.toMatch(/account\./i);
    return;
  }
  await page.waitForURL(/(\/auth\/login|account\.)/i, { timeout: 20_000 });
  expect(page.url()).toMatch(/(auth\/login|account\.)/i);
});

test('sign-out lands on a signed-out screen, not back in the app', async ({ request }) => {
  // Redirecting to "/" made the SPA 401 and re-enter OIDC, so Account SSO
  // silently signed the user back in. Logout must land on a terminal page.
  const out = await request.get('/auth/logout', { maxRedirects: 0 });
  expect(out.status()).toBe(302);
  expect(out.headers()['location']).toBe('/signed-out');

  const page = await request.get('/signed-out');
  expect(page.status()).toBe(200);
  const html = await page.text();
  expect(html.toLowerCase()).toContain("you're signed out");
  expect(html).not.toContain('/app.js');
});

test('login uses the Account origin configured for the browsed host', async ({ request }) => {
  // Account resolves its issuer per host. Point these at your own deployment
  // to check that a public and a local browsed host each start the flow
  // against the right issuer. No host names are baked into the test suite.
  const cases = [
    ['JOBHUNT_PUBLIC_HOST', 'JOBHUNT_PUBLIC_ACCOUNT_ORIGIN'],
    ['JOBHUNT_LOCAL_HOST', 'JOBHUNT_LOCAL_ACCOUNT_ORIGIN'],
  ]
    .map(([hostVar, originVar]) => ({ host: process.env[hostVar], origin: process.env[originVar] }))
    .filter(({ host, origin }) => host && origin);

  test.skip(cases.length === 0,
    'set JOBHUNT_{PUBLIC,LOCAL}_HOST and JOBHUNT_{PUBLIC,LOCAL}_ACCOUNT_ORIGIN to test issuer routing');

  for (const { host, origin } of cases) {
    const res = await request.get('/auth/login', {
      headers: { Host: host, 'X-Forwarded-Proto': 'https' },
      maxRedirects: 0,
    });
    expect(res.status()).toBe(302);
    expect(res.headers()['location'].startsWith(`${origin}/authorize?`)).toBe(true);
  }
});

test('the top-bar model picker can be filtered by name or provider', async ({ page }) => {
  const settings = {
    model: 'gpt-4o-mini',
    location: '',
    fetchMinFit: 40,
    defaultProviderId: 'p1',
    defaultModel: 'gpt-4o-mini',
    providers: [
      {
        id: 'p1', label: 'OpenAI', isDefault: true, model: 'gpt-4o-mini',
        models: ['gpt-4o', 'gpt-4o-mini', 'gpt-5', 'o3-mini'],
      },
      {
        id: 'p2', label: 'Anthropic', isDefault: false, model: 'claude-sonnet-4-5',
        models: ['claude-sonnet-4-5', 'claude-opus-4-1', 'claude-haiku-3-5'],
      },
    ],
  };
  await page.route('**/auth/me', (route) => route.fulfill({ json: { name: 'Tester' } }));
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/settings') return route.fulfill({ json: settings });
    if (path === '/api/cv/master') return route.fulfill({ json: { content: 'Jane Doe — engineer' } });
    if (path === '/api/vacancies') return route.fulfill({ json: { items: [], counts: {} } });
    if (path === '/api/docs') return route.fulfill({ json: { items: [] } });
    if (/^\/api\/ai\/providers\/[^/]+\/default$/.test(path)) {
      const providerId = path.split('/')[4];
      const { model } = route.request().postDataJSON();
      return route.fulfill({
        json: {
          ...settings,
          model,
          defaultModel: model,
          defaultProviderId: providerId,
          providers: settings.providers.map((p) => ({ ...p, isDefault: p.id === providerId })),
        },
      });
    }
    return route.fulfill({ json: {} });
  });

  await page.goto('/');
  await page.locator('#modelPill').click();
  const search = page.locator('.model-menu-search-input');
  await expect(search).toBeFocused();
  await expect(page.locator('.model-menu-item')).toHaveCount(7);

  await search.fill('opus');
  await expect(page.locator('.model-menu-item')).toHaveCount(1);
  await expect(page.locator('.model-menu-item')).toHaveText('claude-opus-4-1');
  await expect(page.locator('.model-menu-group-head')).toHaveText('Anthropic');

  await search.fill('anthropic haiku');
  await expect(page.locator('.model-menu-item')).toHaveText('claude-haiku-3-5');

  await search.fill('no-such-model');
  await expect(page.locator('.model-menu-item')).toHaveCount(0);
  await expect(page.locator('.model-menu-empty')).toHaveText('No models match your search');

  await search.fill('gpt');
  await expect(page.locator('.model-menu-item')).toHaveCount(3);
  await page.locator('.model-menu-item', { hasText: 'gpt-5' }).click();
  await expect(page.locator('#modelPillLabel')).toHaveText('OpenAI · gpt-5');
  await expect(page.locator('.model-menu')).toHaveCount(0);

  // Enter picks the first visible match after filtering.
  await page.locator('#modelPill').click();
  await page.locator('.model-menu-search-input').fill('haiku');
  await page.locator('.model-menu-search-input').press('Enter');
  await expect(page.locator('#modelPillLabel')).toHaveText('Anthropic · claude-haiku-3-5');
});

test('the top bar collapses account actions into an avatar menu', async ({ page }) => {
  await mockAppShell(page);

  await page.setViewportSize({ width: 1100, height: 700 });
  await page.goto('/');

  // One trigger on the right; everything else lives inside it.
  await expect(page.locator('#accountBtn')).toBeVisible();
  await expect(page.locator('#userAvatar')).toHaveText('TP');
  await expect(page.locator('#accountMenu')).toBeHidden();
  await expect(page.locator('#themeBtn')).toBeHidden();
  await expect(page.locator('#fetchLog')).toHaveCount(0);

  await page.locator('#accountBtn').click();
  await expect(page.locator('#accountMenu')).toBeVisible();
  await expect(page.locator('#accountBtn')).toHaveAttribute('aria-expanded', 'true');
  for (const label of ['Update vacancies', 'Dark theme', 'Sign out']) {
    await expect(page.locator('#accountMenu .menu-item', { hasText: label })).toBeVisible();
  }

  // Every action uses the same font family and size.
  const fonts = await page
    .locator('#accountMenu .menu-item')
    .evaluateAll((els) => els.map((e) => {
      const s = getComputedStyle(e);
      return `${s.fontFamily}|${s.fontSize}`;
    }));
  expect(new Set(fonts).size).toBe(1);

  // Theme toggle updates the menu copy and leaves the menu open.
  await page.locator('#themeBtn').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(page.locator('#themeLabel')).toHaveText('Light theme');
  await expect(page.locator('#accountMenu')).toBeVisible();
  await page.locator('#themeBtn').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.locator('#themeLabel')).toHaveText('Dark theme');
  await expect(page.locator('#accountMenu')).toBeVisible();

  // Escape closes it again.
  await page.keyboard.press('Escape');
  await expect(page.locator('#accountMenu')).toBeHidden();
});

test('header and tab strip stay pinned together while scrolling', async ({ page }) => {
  await mockAppShell(page);
  await page.setViewportSize({ width: 1100, height: 700 });
  await page.goto('/');

  await page.evaluate(() => {
    const spacer = document.createElement('div');
    spacer.style.height = '3000px';
    document.querySelector('main').prepend(spacer);
  });
  await page.evaluate(() => window.scrollTo(0, 1200));
  await page.waitForTimeout(100);

  const topbar = await page.locator('.topbar').boundingBox();
  const tabs = await page.locator('.tabs').boundingBox();
  expect(Math.round(topbar.y)).toBe(0);
  expect(Math.round(tabs.y)).toBe(Math.round(topbar.height));
  // Both are inside the single sticky wrapper.
  expect(await page.locator('#appTop .topbar').count()).toBe(1);
  expect(await page.locator('#appTop .tabs').count()).toBe(1);
});

test('an update reports progress in the panel, without a log window', async ({ page }) => {
  await mockAppShell(page, {
    onFetch: () => {
      const events = [
        ['start', { sources: ['linkedin'], startedAt: Date.now() - 1200, minFit: 40 }],
        ['source', { name: 'linkedin', fetched: 10, added: 2 }],
        [
          'done',
          {
            added: 2,
            reviewed: 0,
            skipped: 1,
            flagged: 0,
            minFit: 40,
            results: [{ name: 'linkedin', fetched: 10, added: 2 }],
            fetchedAt: Date.now(),
            durationMs: 1200,
          },
        ],
      ];
      return events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join('');
    },
  });
  await page.goto('/');

  await page.locator('#accountBtn').click();
  await page.locator('#fetchBtn').click();

  await expect(page.locator('#fetchPanel')).toBeVisible();
  await expect(page.locator('#fetchTitle')).toHaveText('Update complete');
  await expect(page.locator('#fetchStatus')).toContainText('Last updated');
  await expect(page.locator('#fetchSummary')).toContainText('added');
  // The floating update-log window is gone for good.
  await expect(page.locator('#fetchLog')).toHaveCount(0);
  // The menu action resets to its plain label (icon is its own element).
  await expect(page.locator('#fetchBtn .btn-label')).toHaveText('Update vacancies');
});

/** Route the authenticated shell so UI specs need no Zeal Account session. */
async function mockAppShell(page, { onFetch } = {}) {
  const settings = {
    model: 'gpt-4o-mini',
    location: '',
    fetchMinFit: 40,
    defaultProviderId: 'p1',
    defaultModel: 'gpt-4o-mini',
    providers: [
      { id: 'p1', label: 'OpenAI', isDefault: true, model: 'gpt-4o-mini', models: ['gpt-4o-mini'] },
    ],
  };
  await page.route('**/auth/me', (route) => route.fulfill({ json: { name: 'Tester Person' } }));
  await page.route('**/api/**', (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/settings') return route.fulfill({ json: settings });
    if (pathname === '/api/cv/master') return route.fulfill({ json: { content: 'Jane Doe — engineer' } });
    if (pathname === '/api/vacancies/fetch/status') return route.fulfill({ json: { running: false } });
    if (pathname === '/api/vacancies/fetch' && onFetch) {
      return route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
        body: onFetch(),
      });
    }
    if (pathname === '/api/vacancies') {
      return route.fulfill({
        json: {
          items: [],
          counts: { all: 0, new: 0, applied: 0, interview: 0, offer: 0, rejected: 0, flagged: 0 },
        },
      });
    }
    if (pathname === '/api/docs') return route.fulfill({ json: { items: [] } });
    return route.fulfill({ json: {} });
  });
}

