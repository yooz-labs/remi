/**
 * Your own image in your message as a person sees it, in headless Chromium: the real app against the
 * composer fixture, and the real chat in every state, one PNG each in `$REMI_BROWSER_ARTIFACTS`.
 * Every image is drawn by the test. Run with `REMI_BROWSER_TESTS=1`.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { type UUID, createIdentity } from '@remi/shared';
import { createTranscriptContent } from '@remi/shared/protocol.ts';
import { PNG } from '../../../daemon/tests/helpers/composer-client.ts';
import { startComposerFixture } from '../../../daemon/tests/helpers/composer-fixture.ts';
import { type AppBrowser, messageBox, startAppBrowser } from '../helpers/app-browser';

const enabled = process.env['REMI_BROWSER_TESTS'] === '1';
const browserTest = enabled ? test : test.skip;
let directory: string;
let artifacts: string;
let browser: AppBrowser;

beforeAll(async () => {
  if (!enabled) return;
  directory = mkdtempSync(join(tmpdir(), 'remi-sent-images-'));
  artifacts = process.env['REMI_BROWSER_ARTIFACTS'] ?? join(directory, 'artifacts');
  mkdirSync(artifacts, { recursive: true });
  browser = await startAppBrowser(directory);
}, 120_000);
afterAll(async () => {
  if (!enabled) return;
  await browser?.close();
  rmSync(directory, { recursive: true, force: true });
}, 60_000);

const focusName = (page: Page) =>
  page.evaluate(() => {
    const { activeElement: active } = document;
    return active?.getAttribute('aria-label') ?? active?.querySelector('img')?.alt ?? active?.textContent;
  });
const settle = async (page: Page) => {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(600);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    ),
  ).toBeLessThanOrEqual(0);
};

for (const width of [390, 1280])
  for (const theme of ['light', 'dark'])
    browserTest(
      `every state at ${width} in ${theme}`,
      async () => {
        const { page, close } = await browser.page({ width, height: width === 390 ? 844 : 800 });
        const shoot = async (name: string) => {
          await settle(page);
          await page.screenshot({ path: join(artifacts, `${name}-${width}-${theme}.png`) });
        };
        const open = async (state: string) => {
          await page.goto(
            `${browser.origin}/tests/browser/sent-images-harness.html?state=${state}&theme=${theme}`,
          );
          await page.locator('html[data-staged]').waitFor();
          await page.locator('[data-sent-image=waiting]').first().waitFor({ state: 'detached' });
        };
        for (const state of [
          'one',
          'three',
          'nine',
          'sending',
          'refused',
          'bare-sending',
          'bare-refused',
        ]) {
          await open(state);
          const row = page.getByRole('group', { name: /in your message/ }).first();
          await row.getByRole('button').first().waitFor();
          await shoot(state);
          const boxes = await row.getByRole('button').evaluateAll((all) =>
            all.map((each) => {
              const { top, width: w, height } = each.getBoundingClientRect();
              return { top, width: w, height };
            }),
          );
          const single = state !== 'three' && state !== 'nine';
          for (const box of boxes) {
            expect(box.height).toBeLessThanOrEqual(single ? 112 : 68);
            expect(box.width).toBeLessThanOrEqual(200);
          }
          expect(new Set(boxes.map(({ top }) => top)).size).toBe(1);
          // Whole and in its own shape.
          for (const cut of await row.locator('img').evaluateAll((all) =>
            all.map((each) => {
              const image = each as HTMLImageElement;
              return getComputedStyle(image).objectFit === 'contain' && image.naturalWidth <= 640;
            }),
          ))
            expect(cut).toBe(true);
        }
        await open('nine');
        await page.getByRole('button', { name: /^Show \d more images$/ }).click();
        await page.getByRole('dialog').waitFor();
        await shoot('dialog');
        await open('failed');
        await page.getByText('1 image', { exact: true }).first().waitFor();
        expect(await page.locator('img').count()).toBe(0);
        await shoot('failed');
        await open('line');
        await page.getByRole('button', { name: '1 image' }).first().waitFor();
        expect(await page.locator('img').count()).toBe(0);
        await shoot('line');
        await close();
        expect(browser.errors).toEqual([]);
      },
      240_000,
    );

browserTest(
  'the keyboard opens, moves and closes the dialog, and the focus returns to the preview',
  async () => {
    const { page, close } = await browser.page({ width: 390, height: 844 });
    await page.goto(`${browser.origin}/tests/browser/sent-images-harness.html?state=three`);
    const second = page.getByRole('button', { name: 'Your image, 2 of 3' });
    await second.locator('img').waitFor();
    await second.focus();
    await page.keyboard.press('Enter');
    const dialog = (name: string) => page.getByRole('dialog', { name });
    await dialog('Your image, 2 of 3').waitFor();
    expect(await focusName(page)).toBe('Close image');
    for (const [key, place] of [
      ['ArrowRight', 3],
      ['ArrowRight', 3],
      ['ArrowLeft', 2],
      ['ArrowLeft', 1],
      ['ArrowLeft', 1],
    ] as const) {
      await page.keyboard.press(key);
      await dialog(`Your image, ${place} of 3`).waitFor();
    }
    // At the end the button stays, and so does the keyboard.
    await page.getByRole('button', { name: 'Next image' }).click();
    await page.getByRole('button', { name: 'Next image' }).click();
    await page.keyboard.press('ArrowLeft');
    await dialog('Your image, 2 of 3').waitFor();
    // The chat behind the dialog cannot be reached.
    for (let presses = 0; presses < 6; presses++) {
      await page.keyboard.press('Tab');
      expect(
        await page.evaluate(
          () =>
            document.activeElement === document.body ||
            document.activeElement?.closest('dialog') !== null,
        ),
      ).toBe(true);
    }
    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({ state: 'detached' });
    expect(await focusName(page)).toBe('Your image, 2 of 3');
    await close();
    expect(browser.errors).toEqual([]);
  },
  120_000,
);

browserTest(
  'the focus has somewhere to go when the button that opened an image is gone',
  async () => {
    const { page, close } = await browser.page({ width: 390, height: 844 });
    const open = async (state: string) => {
      await page.goto(`${browser.origin}/tests/browser/sent-images-harness.html?state=${state}`);
      await page.locator('html[data-staged]').waitFor();
    };
    /** The dialog is gone, and this element has the focus. The app moves it right after that. */
    const focusOn = (selector: string) =>
      page.waitForFunction(
        (wanted) => !document.querySelector('dialog') && document.activeElement?.matches(wanted),
        selector,
      );
    const focusedText = () => page.evaluate(() => document.activeElement?.textContent);

    // The third image goes behind "+N" in a narrower window.
    await open('three');
    const third = page.getByRole('button', { name: 'Your image, 3 of 3' });
    await third.locator('img').waitFor();
    await third.focus();
    await page.keyboard.press('Enter');
    await page.getByRole('dialog').waitFor();
    await page.setViewportSize({ width: 280, height: 844 });
    await page
      .locator('[data-sent-image] img[alt="Your image, 3 of 3"]')
      .waitFor({ state: 'detached' });
    await page.keyboard.press('Escape');
    await focusOn('[tabindex="-1"]');
    expect(await focusedText()).toContain('Keep the button inside the card');
    await page.setViewportSize({ width: 390, height: 844 });

    // The same without a dialog: the preview that has the focus goes away.
    await open('three');
    await third.locator('img').waitFor();
    await third.focus();
    await page.setViewportSize({ width: 280, height: 844 });
    await focusOn('[data-more-images]');
    await page.setViewportSize({ width: 390, height: 844 });
    await focusOn('[data-sent-image]');
    await page.evaluate(() => (window as unknown as { setView(to: string): void }).setView('line'));
    await focusOn('[data-image-line]');
    await page.evaluate(() => (window as unknown as { forgetImages(): void }).forgetImages());
    await focusOn('[data-message-box]');

    // One line, and the image cannot be decoded: the button becomes plain text under the dialog.
    await open('breaks');
    await page.getByRole('button', { name: '1 image' }).first().click();
    await page.getByText('This image cannot be shown any more.').waitFor();
    expect(await page.getByRole('dialog').count()).toBe(1);
    await page.keyboard.press('Escape');
    await focusOn('[tabindex="-1"]');
    expect(await focusedText()).toContain('1 image');

    // The message itself goes away under the dialog.
    await open('one');
    await page.getByRole('button', { name: 'Your image' }).first().click();
    await page.getByRole('dialog').waitFor();
    await page.evaluate(() => (window as unknown as { forgetImages(): void }).forgetImages());
    await focusOn('[data-message-box]');
    await close();
    expect(browser.errors).toEqual([]);
  },
  120_000,
);

browserTest(
  'long words wrap in a narrow window, with and without an image',
  async () => {
    const { page, close } = await browser.page({ width: 320, height: 700 });
    for (const theme of ['light', 'dark']) {
      await page.goto(
        `${browser.origin}/tests/browser/sent-images-harness.html?state=words&theme=${theme}`,
      );
      await page.locator('[data-sent-image=ready]').waitFor();
      await settle(page);
      const words = await page.locator('p', { hasText: '/work/atlas/' }).evaluateAll((all) =>
        all.map((each) => {
          const range = document.createRange();
          range.selectNodeContents(each);
          const { left, right } = range.getBoundingClientRect();
          return left >= 0 && right <= window.innerWidth && each.scrollWidth <= each.clientWidth;
        }),
      );
      expect(words).toEqual([true, true, true]);
      await page.screenshot({ path: join(artifacts, `words-320-${theme}.png`) });
    }
    await close();
    expect(browser.errors).toEqual([]);
  },
  120_000,
);

browserTest(
  'One line that was chosen before decodes nothing until a click, and one tab follows another',
  async () => {
    const identity = await createIdentity();
    const fixture = await startComposerFixture({
      mode: 'direct',
      harnesses: ['codex'],
      devices: [identity.publicKey],
    });
    try {
      const child = fixture.child('codex');
      const viewport = { width: 390, height: 844 };
      const { page, close } = await browser.open({ identity, port: child.port, viewport });
      const context = page.context();
      // Counts what the page decodes, and what it lets go. The decoder is the browser's own.
      await context.addInitScript(() => {
        const counts = { opened: 0, closed: 0 };
        const decode = window.createImageBitmap.bind(window);
        const { close: letGo } = ImageBitmap.prototype;
        ImageBitmap.prototype.close = function () {
          counts.closed++;
          letGo.call(this);
        };
        Object.assign(window, {
          counts,
          createImageBitmap: async (file: Blob) => {
            counts.opened++;
            return decode(file);
          },
        });
      });
      const counts = () =>
        page.evaluate(() => (window as unknown as { counts: Record<string, number> }).counts);
      const other = await context.newPage();
      await other.goto(browser.origin);
      const setting = (on: Page, label: string) => on.getByRole('button', { name: label });
      await page.reload();
      for (const each of [page, other])
        await each.getByRole('button', { name: /settings/i }).first().click();
      await setting(other, 'One line').click();
      await page.waitForFunction(
        () => document.querySelector('[aria-pressed=true]')?.textContent === 'One line',
      );
      // A change of something else, here, keeps it.
      await setting(page, 'large').click();
      expect(await page.evaluate(() => JSON.parse(localStorage.getItem('remi-settings') ?? ''))).toMatchObject(
        { imagesInChat: 'line', fontSize: 'large' },
      );
      await other.close();
      // This page does not know yet that another one chose something else. The choice here counts.
      await setting(page, 'Small previews').click();
      await page.evaluate(() => {
        const stored = JSON.parse(localStorage.getItem('remi-settings') ?? '');
        localStorage.setItem('remi-settings', JSON.stringify({ ...stored, imagesInChat: 'line' }));
      });
      await setting(page, 'Small previews').click();
      expect(await page.evaluate(() => localStorage.getItem('remi-settings'))).toContain(
        '"imagesInChat":"previews"',
      );
      await setting(page, 'One line').click();

      await page.reload();
      const box = messageBox(page);
      await page.getByText('work', { exact: true }).first().click();
      await box.text.and(page.locator(':enabled')).waitFor();
      await box.text.fill('What is this?');
      await box.addImage('drawing.png', PNG);
      await box.send.click();
      await page.getByText('Accepted by Codex').waitFor();
      await page.waitForTimeout(500);
      expect(await counts()).toEqual({ opened: 0, closed: 0 });
      await page.getByRole('button', { name: '1 image' }).click();
      await page.getByRole('dialog').locator('img').waitFor();
      expect(await counts()).toEqual({ opened: 1, closed: 1 });
      await close();
      expect(browser.errors).toEqual([]);
    } finally {
      await fixture.stop();
    }
  },
  180_000,
);

browserTest(
  'an image that is sent while Claude works stands there once, with its picture',
  async () => {
    const identity = await createIdentity();
    const fixture = await startComposerFixture({
      mode: 'direct',
      harnesses: ['claude'],
      devices: [identity.publicKey],
    });
    try {
      const child = fixture.child('claude');
      const viewport = { width: 390, height: 844 };
      const { page, close } = await browser.open({ identity, port: child.port, viewport });
      const box = messageBox(page);
      await page.getByText('work', { exact: true }).first().click();
      await box.text.and(page.locator(':enabled')).waitFor();
      await child.command('busy');
      await box.text.fill('What is this?');
      await box.addImage('drawing.png', PNG);
      let enter = () => {};
      const typed = new Promise<void>((done) => {
        child.launched.beforeEnter(() => {
          done();
          return new Promise<void>((go) => (enter = go));
        });
      });
      await box.send.click();
      await typed;
      const image = page.getByRole('img', { name: 'Your image', exact: true });
      // In the chat. The list of sessions shows the newest text as well.
      const rows = page.locator('[data-message-row]');
      const once = async (state: string) => {
        await image.waitFor();
        await settle(page);
        expect([await image.count(), await rows.count()]).toEqual([1, 1]);
        const text = await rows.innerText();
        expect(text).toContain('What is this?');
        expect(text).not.toContain('@"');
        await page.screenshot({
          path: join(artifacts, `working-claude-${state}-390.png`),
          mask: [page.getByText(hostname().split('.')[0] ?? '')],
          maskColor: '#bbbbbb',
        });
      };
      // The entry comes before the host's answer, with the text that Claude has: the words and the
      // name of the file.
      const written = 'What is this? @"/fixture/images/drawing.png"';
      const message = {
        id: crypto.randomUUID(),
        sessionId: child.sessionId,
        sender: 'user',
        content: written,
        createdAt: new Date().toISOString(),
        state: 'delivered',
        isEditing: false,
        bullets: [],
      } as unknown as Parameters<typeof createTranscriptContent>[4];
      for (const { id } of child.adapter.directConnections())
        child.adapter.sendRaw(
          id,
          createTranscriptContent(child.sessionId as UUID, 'entry-1', 'user', written, message, false),
        );
      await once('entry');
      enter();
      await page.getByText('Typed into Claude').waitFor();
      await once('answered');
      // What the host typed has that form.
      expect(await child.written()).toMatch(/What is this\? @"\/[^"]+\.png"/);
      await close();
      expect(browser.errors).toEqual([]);
    } finally {
      await fixture.stop();
    }
  },
  120_000,
);

browserTest(
  'the app shows a sent image at once, as one line when a person chose that, and stores nothing of it',
  async () => {
    const identity = await createIdentity();
    const fixture = await startComposerFixture({
      mode: 'direct',
      harnesses: ['codex'],
      devices: [identity.publicKey],
    });
    try {
      const child = fixture.child('codex');
      const viewport = { width: 390, height: 844 };
      const { page, close } = await browser.open({ identity, port: child.port, viewport });
      const box = messageBox(page);
      const openSession = async () => {
        await page.getByText('work', { exact: true }).first().click();
        await box.text.and(page.locator(':enabled')).waitFor();
      };
      await openSession();
      const picture = Buffer.from(
        await page.evaluate(() => {
          const canvas = document.createElement('canvas');
          canvas.width = 1500;
          canvas.height = 750;
          const context = canvas.getContext('2d') as CanvasRenderingContext2D;
          context.fillStyle = '#3366aa';
          context.fillRect(0, 0, 1500, 750);
          return canvas.toDataURL('image/png').split(',')[1] ?? '';
        }),
        'base64',
      );
      await box.text.fill('What is this?');
      await box.addImage('drawing.png', picture);
      await box.send.click();
      const image = page.getByRole('img', { name: 'Your image', exact: true });
      await image.waitFor();
      expect(
        await image.evaluate((each) => {
          const { naturalWidth, naturalHeight, clientWidth, clientHeight } = each as HTMLImageElement;
          return [naturalWidth, naturalHeight, clientWidth <= 200, clientHeight <= 112];
        }),
      ).toEqual([640, 320, true, true]);
      await page.getByText('Accepted by Codex').waitFor();
      expect(await image.count()).toBe(1);

      const stored = await page.evaluate(async () => ({
        local: JSON.stringify({ ...localStorage }),
        session: JSON.stringify({ ...sessionStorage }),
        databases: (await indexedDB.databases()).map(({ name }) => name),
        caches: await caches.keys(),
      }));
      for (const part of ['blob:', 'data:image', 'drawing.png', picture.toString('base64').slice(0, 40)])
        expect(stored.local + stored.session).not.toContain(part);
      expect([stored.databases, stored.caches]).toEqual([[], []]);

      const choose = async (label: string) => {
        await page.getByRole('button', { name: /back/i }).first().click();
        await page.getByRole('button', { name: /settings/i }).first().click();
        const choice = page.getByRole('button', { name: label });
        await page.getByRole('heading', { name: 'Images in chat' }).scrollIntoViewIfNeeded();
        await choice.click();
        expect(await choice.getAttribute('aria-pressed')).toBe('true');
        // After the colors have changed.
        await page.waitForTimeout(600);
        const name = label === 'One line' ? 'line' : 'previews';
        await page.screenshot({ path: join(artifacts, `setting-390-${name}.png`) });
        await page.getByRole('button', { name: 'Close settings' }).click();
      };
      await choose('Small previews');
      await openSession();
      await image.waitFor();
      await choose('One line');
      await openSession();
      const line = page.getByRole('button', { name: '1 image' });
      await line.waitFor();
      expect(await image.count()).toBe(0);
      await line.click();
      await page.getByRole('dialog', { name: 'Your image' }).locator('img').waitFor();
      await page.keyboard.press('Escape');
      await page.getByRole('dialog').waitFor({ state: 'detached' });
      expect(await focusName(page)).toBe('1 image');

      await page.reload();
      expect(await page.evaluate(() => localStorage.getItem('remi-settings'))).toContain(
        '"imagesInChat":"line"',
      );
      await page.getByRole('button', { name: /settings/i }).first().click();
      expect(
        await page.getByRole('button', { name: 'One line' }).getAttribute('aria-pressed'),
      ).toBe('true');
      await close();
      expect(browser.errors).toEqual([]);
    } finally {
      await fixture.stop();
    }
  },
  180_000,
);
