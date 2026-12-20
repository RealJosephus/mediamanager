import assert from 'node:assert/strict';
import test from 'node:test';
import { administrator } from './fixtures/dashboard/administrator.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres'];

test('the official Jellyfin Web administrator creates a backup and sees the new archive in the list', { timeout: 240000 }, async t => {
  const { fixture, client, page, responses, check } = await administrator(t);
  await page.goto(client.origin + '/index.html#/dashboard/backups');
  const create = page.getByRole('button', { name: 'Create Backup', exact: true });
  await create.click({ timeout: 65000 });
  const form = page.getByRole('dialog').filter({ has: page.locator('input[name="Database"]') });
  assert.ok(await form.locator('input[name="Database"]').isChecked());
  await form.locator('input[name="Subtitles"]').check();
  const post = page.waitForResponse(response => new URL(response.url()).origin === fixture.origin &&
    new URL(response.url()).pathname.toLowerCase() === '/backup/create' && response.request().method() === 'POST');
  await form.getByRole('button', { name: 'Create', exact: true }).click();
  const warning = page.locator('[role="dialog"],[role="alertdialog"]').filter({
    has: page.getByRole('button', { name: 'Create', exact: true }), hasNot: page.locator('input[name="Database"]')
  });
  if (await Promise.race([post.then(() => false), warning.waitFor({ state: 'visible' }).then(() => true)])) {
    await warning.getByRole('button', { name: 'Create', exact: true }).click();
  }
  const response = await post;
  assert.equal(response.status(), 200, fixture.errors.join('\n'));
  const manifest = await response.json();
  assert.deepEqual(manifest.Options, { Database: true, Metadata: false, Subtitles: true, Trickplay: false });
  await page.getByText(manifest.Path, { exact: true }).waitFor({ state: 'visible' });
  assert.ok(responses.some(r => r.method === 'GET' && r.path.toLowerCase() === '/backup' && r.status === 200));
  check({ archive: manifest.Path, options: manifest.Options });
});
