import assert from 'node:assert/strict';
import test from 'node:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { administrator } from './fixtures/dashboard/administrator.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres'];

test('Jellyfin Web persists branding, reloads same-format uploads and restores the generated splash screen',
  { timeout: 240000 }, async t => {
    const image = (width: number, background: string) => sharp({
      create: { width, height: 96, channels: 3, background },
    }).png().toBuffer();
    const settings = '/System/Configuration/branding';
    const splash = '/Branding/Splashscreen';
    const { fixture, client, page, check } = await administrator(t, async instance => {
      const root = instance.application.branding.dataPath;
      assert.ok(root);
      await writeFile(path.join(root, 'splashscreen.png'), await image(128, '#247832'));
      const response = await instance.administratorRequest(settings, {
        method: 'POST', body: { SplashscreenEnabled: true, LoginDisclaimer: 'Welcome', CustomCss: '' },
      });
      assert.equal(response.status, 204);
    });
    const onApi = (route: string, method: string) => page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === fixture.origin && url.pathname.toLowerCase() === route.toLowerCase() && response.request().method() === method;
    });
    const displayed = async (width: number) => {
      await page.waitForFunction(({ address, width }) => Array.from(document.images).some(img =>
        img.currentSrc.startsWith(address) && img.complete && img.naturalWidth === width && img.naturalHeight === 96),
        { address: fixture.origin + splash, width });
    };
    await page.goto(client.origin + '/index.html#/dashboard/branding');
    await displayed(128);
    const enabled = page.locator('input[name="SplashscreenEnabled"]');
    assert.ok(await enabled.isChecked());
    const disclaimer = 'Welcome to the library\nUse your own account.';
    const css = ':root { --library-accent: #568475; }';
    const login = page.locator('textarea[name="LoginDisclaimer"]');
    const customCss = page.locator('textarea[name="CustomCss"]');
    await login.fill(disclaimer);
    await customCss.fill(css);
    const [saved] = await Promise.all([onApi(settings, 'POST'), page.getByRole('button', { name: 'Save', exact: true }).click()]);
    assert.equal(saved.status(), 204);
    assert.deepEqual(await (await fetch(fixture.origin + '/Branding/Configuration')).json(), {
      LoginDisclaimer: disclaimer, CustomCss: css, SplashscreenEnabled: true,
    });
    const picker = page.locator('input[type="file"][accept="image/*"]');
    for (const width of [160, 192]) {
      const buffer = await image(width, width === 160 ? '#d02010' : '#1020d0');
      const [uploaded] = await Promise.all([onApi(splash, 'POST'),
        picker.setInputFiles({ name: 'welcome.png', mimeType: 'image/png', buffer })]);
      assert.equal(uploaded.status(), 204);
      assert.equal(uploaded.request().headers()['if-match'], undefined);
      // The upload handler previews a local data URL. Reopen the dashboard
      // and check the actual public image loaded by an independent request.
      await page.reload();
      await displayed(width);
      assert.equal(await login.inputValue(), disclaimer);
      assert.equal(await customCss.inputValue(), css);
      const actual = await fetch(fixture.origin + splash + '?Format=Png');
      assert.equal(actual.status, 200);
      const metadata = await sharp(Buffer.from(await actual.arrayBuffer())).metadata();
      assert.equal(metadata.width, width);
    }
    const [deleted] = await Promise.all([onApi(splash, 'DELETE'),
      page.getByRole('button', { name: 'Delete Custom Image', exact: true }).click()]);
    assert.equal(deleted.status(), 204);
    await displayed(128);
    const config = await (await fixture.administratorRequest(settings)).json();
    assert.equal(config.SplashscreenLocation ?? null, null);
    assert.equal(config.SplashscreenEnabled, true);
    assert.equal(config.LoginDisclaimer, disclaimer);
    check({ generatedWidth: 128, uploadedWidths: [160, 192] });
  });
