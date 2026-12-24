/** The real app from source in a headless Chromium of its own. It keeps nothing after `close`. */
import * as fs from 'node:fs';
import { join, resolve } from 'node:path';
import { type Page, chromium } from '@playwright/test';
import { type RemiIdentity, serializeIdentity } from '@remi/shared';
import { createServer } from 'vite';

const WEB = resolve(import.meta.dir, '../..');
const ROOT = resolve(WEB, '../..');
/** As the other browser fixtures here. Without it, Playwright's own Chromium. */
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

/** `directory` is a private folder: the browser's home, its temporary files and Vite's cache. */
export async function startAppBrowser(directory: string) {
  const cleanups: Array<() => Promise<unknown>> = [];
  const close = async () => {
    const failures: unknown[] = [];
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch((e) => failures.push(e));
    if (failures.length > 0) throw new AggregateError(failures, 'Browser cleanup failed');
  };
  try {
    const vite = await createServer({
      root: WEB,
      configFile: join(WEB, 'vite.config.ts'),
      cacheDir: join(directory, 'vite-cache'),
      logLevel: 'error',
      server: {
        host: '127.0.0.1',
        port: 0,
        fs: {
          allow: [
            ROOT,
            ...[join(WEB, 'node_modules'), join(ROOT, 'node_modules'), join(ROOT, 'node_modules/.bun')]
              .filter(fs.existsSync)
              .map((path) => fs.realpathSync(path)),
          ],
        },
      },
    });
    cleanups.push(() => vite.close());
    await vite.listen();
    const address = vite.httpServer?.address();
    if (!address || typeof address === 'string') throw new Error('No Vite address');
    const executablePath =
      process.env['REMI_BROWSER_EXECUTABLE'] ?? (fs.existsSync(CHROME) ? CHROME : undefined);
    const browser = await chromium.launch({
      ...(executablePath && { executablePath }),
      env: { HOME: directory, TMPDIR: directory, PATH: '/usr/bin:/bin' },
    });
    cleanups.push(() => browser.close());
    const errors: string[] = [];
    return {
      close,
      /** Errors that no code of the app caught. */
      errors,
      origin: `http://127.0.0.1:${address.port}`,
      /** An empty page in a profile of its own. */
      async page(viewport: { readonly width: number; readonly height: number }) {
        const context = await browser.newContext({ viewport });
        const page = await context.newPage();
        page.setDefaultTimeout(30_000);
        page.on('pageerror', (error) => errors.push(error.message));
        return { page, close: () => context.close() };
      },
      /** The app with one saved daemon, in a profile of its own. */
      async open(options: {
        readonly identity: RemiIdentity;
        readonly port: number;
        readonly viewport: { readonly width: number; readonly height: number };
      }): Promise<{ page: Page; close: () => Promise<void> }> {
        const context = await browser.newContext({ viewport: options.viewport });
        await context.addInitScript(
          ({ identity, url }) => {
            localStorage.setItem('remi-identity', identity);
            localStorage.setItem('remi-connections', JSON.stringify([url]));
          },
          {
            identity: serializeIdentity(options.identity),
            url: `ws://127.0.0.1:${options.port}/ws`,
          },
        );
        const page = await context.newPage();
        page.setDefaultTimeout(20_000);
        page.on('pageerror', (error) => errors.push(error.message));
        await page.goto(`http://127.0.0.1:${address.port}`);
        return { page, close: () => context.close() };
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
export type AppBrowser = Awaited<ReturnType<typeof startAppBrowser>>;

/** The message box on a page, as a person uses it. */
export function messageBox(page: Page) {
  const text = page.locator('textarea');
  const send = page.getByRole('button', { name: /^Send (message|image draft)/ });
  return {
    text,
    send,
    async write(message: string) {
      await text.fill(message);
      await send.click();
    },
    async addImage(name: string, buffer: Buffer) {
      const mimeType = buffer[0] === 0x89 ? 'image/png' : 'image/jpeg';
      const input = page.locator('[data-composer-image-input]');
      const chip = (phase: string) => page.locator(`[data-composer-image=${phase}]`);
      for (let tries = 0; tries < 4; tries++) {
        await input.setInputFiles({ name, mimeType, buffer });
        await chip('uploading').waitFor({ state: 'detached' }).catch(() => {});
        await chip('staged').or(chip('failed')).first().waitFor();
        // The host's decoder has a deadline that a busy machine misses. Picked again, it replaces.
        if ((await chip('failed').count()) === 0) return;
      }
      throw new Error('The image was not staged');
    },
  };
}
