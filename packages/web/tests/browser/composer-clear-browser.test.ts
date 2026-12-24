import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createIdentity } from '@remi/shared';
import { report, until } from '../../../daemon/tests/composer/fixture.ts';
import { startComposerFixture } from '../../../daemon/tests/helpers/composer-fixture.ts';
import { messageBox, startAppBrowser } from '../helpers/app-browser';

const browserTest = process.env['REMI_BROWSER_TESTS'] === '1' ? test : test.skip;

browserTest('clear and keep a computer draft in light and dark', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'remi-clear-browser-'));
  const artifacts = process.env['REMI_BROWSER_ARTIFACTS'] ?? directory;
  mkdirSync(artifacts, { recursive: true });
  try {
    const browser = await startAppBrowser(directory);
    try {
      const identity = await createIdentity();
      for (const width of [390, 1280]) {
        for (const colorScheme of ['light', 'dark'] as const) {
          const fixture = await startComposerFixture({
            mode: 'direct',
            harnesses: ['claude'],
            devices: [identity.publicKey],
          });
          try {
            const child = fixture.child('claude');
            const app = await browser.open({
              identity, port: child.port, viewport: { width, height: 900 },
            });
            try {
              const { page } = app;
              await page.emulateMedia({ colorScheme });
              await page.locator(`html[data-theme="${colorScheme}"]`).waitFor();
              const box = messageBox(page);
              await page.getByText('work', { exact: true }).first().click();
              await box.text.and(page.locator(':enabled')).waitFor();
              await child.launched.print(report('idle'));
              await child.launched.type('synthetic draft at the terminal');
              await box.text.fill('Message from the browser');
              await box.send.click();
              await page.getByText('There is unsent text at the computer.').waitFor();
              expect(await box.text.inputValue()).toBe('Message from the browser');
              const open = page.getByRole('button', { name: 'Clear it...' });
              const picture = async (state: string) => {
                await page.evaluate(() => document.fonts.ready);
                await page.screenshot({
                  path: join(artifacts, `clear-${state}-${width}-${colorScheme}.png`),
                  mask: [page.getByText(hostname().split('.')[0] ?? '')],
                  maskColor: '#bbbbbb',
                });
              };
              await picture('offer');
              await open.click();
              await page.getByText('Text typed at the computer will be lost.').waitFor();
              await picture('confirm');
              await page.getByRole('button', { name: 'Keep', exact: true }).click();
              expect(await child.written()).toBe('synthetic draft at the terminal');
              await open.click();
              await page.getByRole('button', { name: 'Clear', exact: true }).click();
              await page.getByText('Clearing the message box at the computer.').waitFor({ state: 'hidden' });
              expect(await child.written()).toBe('synthetic draft at the terminal\x03');
              expect(await box.text.inputValue()).toBe('Message from the browser');
              expect(child.requests.composer).toBe(1);
              await box.send.click();
              await until(() => child.launched.bytes().endsWith('\r'), 'the browser Send');
              await child.launched.took('Message from the browser');
            } finally {
              await app.close();
            }
          } finally {
            await fixture.stop();
          }
        }
      }
    } finally {
      await browser.close();
    }
  } finally {
    if (artifacts !== directory) rmSync(directory, { recursive: true, force: true });
  }
}, 180_000);
