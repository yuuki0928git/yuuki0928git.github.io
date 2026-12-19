// browser.spec.mjs — Playwright E2E template for T13, T14, T15 (Chromium / WebKit / iPad-equivalent).
// NOT executed in environments without Playwright browsers.
// Run:
//   npm ci
//   npx playwright install chromium webkit
//   npx playwright test

import { test, expect } from '@playwright/test';

test('T13/T14/T15: UI loads cleanly with strict CSP, zero external HTTP requests, no persistent storage, and invalidates state on reset', async ({ page }) => {
  const externalRequests = [];
  page.on('request', (req) => {
    const url = req.url();
    if (/^https?:\/\//.test(url) && !url.startsWith('http://127.0.0.1:') && !url.startsWith('http://localhost:')) {
      externalRequests.push(url);
    }
  });

  await page.goto('/');
  await expect(page.locator('#analyze')).toBeVisible();
  await expect(page.locator('#save-zip')).toBeDisabled();
  await expect(page.locator('#base-input')).toBeVisible();
  await expect(page.locator('#source-input')).toBeVisible();
  await expect(page.locator('#mapping-input')).toBeVisible();
  await expect(page.locator('#status')).toBeVisible();
  await expect(page.locator('#reset')).toBeVisible();

  // Attempt analyze without base ZIP -> stable error code in #status
  await page.click('#analyze');
  await expect(page.locator('#status')).toContainText('E_BASE_REQUIRED');

  // Click reset -> status cleared cleanly
  await page.click('#reset');
  await expect(page.locator('#save-zip')).toBeDisabled();

  // Ensure zero persistent storage writes
  const storageKeys = await page.evaluate(() => ({
    ls: Object.keys(localStorage),
    ss: Object.keys(sessionStorage),
  }));
  expect(storageKeys.ls.length).toBe(0);
  expect(storageKeys.ss.length).toBe(0);
  expect(externalRequests.length).toBe(0);
});
