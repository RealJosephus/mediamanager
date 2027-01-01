import assert from 'node:assert/strict';
import test from 'node:test';
import { administrator } from './fixtures/dashboard/administrator.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres'];

test('Jellyfin Web creates, inspects, cancels and then restores a backup across a production restart', { timeout: 240000 }, async t => {
  const { fixture, client, page, sessionId, responses, check, observeRestart } = await administrator(t, server => server.restart({ managed: true }));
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
  const archive = page.getByRole('listitem').filter({ hasText: manifest.Path });
  await archive.getByText(manifest.Path, { exact: true }).click();
  assert.ok(responses.some(r => r.method === 'GET' && r.path.toLowerCase() === '/backup' && r.status === 200));
  const info = page.getByRole('dialog').filter({ hasText: manifest.Path });
  await info.getByText(manifest.ServerVersion, { exact: true }).waitFor();
  for (const [name, selected] of Object.entries(manifest.Options)) {
    const option = info.locator('input[name="' + name + '"]');
    assert.ok(await option.isDisabled());
    assert.equal(await option.isChecked(), selected);
  }
  await info.getByRole('button', { name: 'OK', exact: true }).click();
  await info.waitFor({ state: 'hidden' });

  // A new server process alone does not prove that the database rolled back.
  const added = await fixture.administratorRequest('/Users/New', { method: 'POST', body: { Name: 'AfterBackup' } });
  assert.equal(added.status, 200);
  const after = await added.json();
  const users = async () => {
    const result = await fixture.administratorRequest('/Users');
    assert.equal(result.status, 200);
    return (await result.json() as Array<{ Id: string }>).map(user => user.Id);
  };
  const original = fixture.application;
  const restore = { name: 'Restore', exact: true };
  const confirm = page.getByRole('dialog').filter({ has: page.getByRole('button', restore) });
  await archive.getByRole('button', restore).click();
  await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
  await confirm.waitFor({ state: 'hidden' });
  assert.equal(fixture.application, original);
  assert.ok((await users()).includes(after.Id));
  assert.ok(!responses.some(r => r.path.toLowerCase() === '/backup/restore'));

  await archive.getByRole('button', restore).click();
  const restart = await observeRestart(async () => {
    const [submitted] = await Promise.all([
      page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).origin === fixture.origin
        && new URL(r.url()).pathname.toLowerCase() === '/backup/restore'),
      confirm.getByRole('button', restore).click(),
    ]);
    assert.equal(submitted.status(), 204);
    assert.deepEqual(submitted.request().postDataJSON(), { ArchiveFileName: manifest.Path });
    // The unmodified dashboard polls the restored public endpoint every 45s.
    await page.getByText('Restore successfully completed', { exact: true }).waitFor({ timeout: 105000 });
  });
  const restored = await users();
  assert.ok(restored.includes(fixture.userId));
  assert.ok(!restored.includes(after.Id));
  assert.equal(responses.filter(r => r.method === 'POST' && r.path.toLowerCase() === '/backup/restore').length, 1);
  assert.ok(restart.authenticated.has(fixture.userId), 'The restored server must accept the dashboard WebSocket again.');
  const active = await fixture.administratorRequest('/Sessions');
  assert.equal(active.status, 200);
  const sessions = await active.json() as Array<{ Id: string; UserId: string; IsActive: boolean }>;
  assert.ok(sessions.some(session => session.Id === sessionId && session.UserId === fixture.userId && session.IsActive),
    'The original dashboard session must be active on the restored server.');
  check({ archive: manifest.Path, options: manifest.Options, restored: true,
    offlineAttempts: restart.offlineAttempts, offlineReads: restart.offlineReads });
});
