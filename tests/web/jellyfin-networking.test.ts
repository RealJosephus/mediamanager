import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { get } from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { administrator } from './fixtures/dashboard/administrator.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres'];

async function material(root: string, password: string, signal: AbortSignal) {
  const keys = path.join(root, 'TLS & local');
  await mkdir(keys);
  const filename = path.join(keys, 'Dashboard certificate.pfx');
  const privateFiles = await mkdtemp(path.join(tmpdir(), 'dashboard-tls-'));
  const key = path.join(privateFiles, 'localhost.key'), pem = path.join(privateFiles, 'localhost.pem');
  const openssl = promisify(execFile);
  try {
    await openssl('openssl', ['req', '-new', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1', '-keyout', key, '-out', pem], { signal });
    await openssl('openssl', ['pkcs12', '-export', '-inkey', key, '-in', pem,
      '-passout', 'env:TEST_BUNDLE_PASSWORD', '-out', filename], { signal, env: { ...process.env, TEST_BUNDLE_PASSWORD: password } });
    return { filename, ca: await readFile(pem) };
  } finally { await rm(privateFiles, { recursive: true, force: true }); }
}

// Verify a TLS request with the generated trust anchor. No global trust or listener settings are changed.
function serverIdentity(port: number, ca: Buffer, signal: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    const request = get({ host: '127.0.0.1', port, path: '/System/Info/Public', ca, signal, agent: false }, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(chunk));
      response.once('error', reject);
      response.once('end', () => {
        try {
          assert.equal(response.statusCode, 200);
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')).Id);
        } catch (error) { reject(error); }
      });
    });
    request.once('error', reject);
  });
}

test('Jellyfin Web selects a server certificate, updates network settings and starts the HTTPS listener on restart',
  { timeout: 240000 }, async t => {
    let phase = 'prepare';
    const paths: string[] = [];
    t.after(() => t.diagnostic(JSON.stringify({ phase, paths })));
    const { fixture, client, page, check } = await administrator(t, undefined, 'books');
    assert.ok(fixture.media?.filename);
    const root = path.dirname(fixture.media.filename), password = randomUUID();
    fixture.secrets.add(password);
    const { filename, ca } = await material(root, password, t.signal);
    page.on('response', response => {
      const url = new URL(response.url());
      if (url.origin === fixture.origin && /^\/(?:Environment\/|System\/Configuration\/network)/iu.test(url.pathname)) {
        paths.push(response.request().method() + ' ' + url.pathname + ' ' + response.status());
      }
    });
    phase = 'choose certificate';
    const route = '/System/Configuration/network';
    const posted = (endpoint: string) => page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === fixture.origin && url.pathname.toLowerCase() === endpoint.toLowerCase()
        && response.request().method() === 'POST';
    });
    await page.goto(client.origin + '/index.html#/dashboard/networking');
    const panel = page.locator('#networkingPage');
    const selected = panel.locator('input[name="CertificatePath"]');
    await selected.locator('..').getByRole('button').click();
    const picker = page.locator('#txtDirectoryPickerPath');
    await picker.waitFor({ state: 'visible' });
    await page.locator('.lnkDirectory').filter({ hasText: root }).click();
    await page.locator('.lnkDirectory').filter({ hasText: 'TLS & local' }).click();
    await page.locator('.lnkFile').filter({ hasText: 'Dashboard certificate.pfx' }).click();
    assert.equal(await picker.inputValue(), filename);
    const [validated] = await Promise.all([posted('/Environment/ValidatePath'),
      page.locator('form').filter({ has: picker }).locator('button[type="submit"]').click()]);
    assert.equal(validated.status(), 204);
    await picker.waitFor({ state: 'hidden' });
    assert.equal(await selected.inputValue(), filename);
    phase = 'save network configuration';
    await panel.locator('input[name="CertificatePassword"]').fill(password);
    await panel.locator('input[name="InternalHttpPort"]').fill(new URL(fixture.origin).port);
    await panel.locator('input[name="InternalHttpsPort"]').fill('0');
    await panel.locator('input[name="EnableHttps"]').check();
    await panel.locator('input[name="KnownProxies"]').fill('192.0.2.1, 198.51.100.8');
    const [saved] = await Promise.all([posted(route), panel.locator('button[type="submit"]').click()]);
    assert.equal(saved.status(), 204);
    const settings = await (await fixture.administratorRequest(route)).json();
    assert.equal(settings.CertificatePath, filename);
    assert.ok(settings.CertificatePassword === password);
    assert.equal(settings.EnableHttps, true);
    assert.deepEqual(settings.KnownProxies, ['192.0.2.1', '198.51.100.8']);
    assert.equal(fixture.application.networkHost.hasPendingRestart, true);
    assert.ok(fixture.application.networkHost.listeners.every(item => item.scheme === 'http'));
    await page.close();
    phase = 'reload configuration and verify the peer';
    await fixture.restart();
    const listener = fixture.application.networkHost.listeners.find(item => item.scheme === 'https');
    assert.ok(listener?.server.listening && listener.port > 0);
    const identity = await serverIdentity(listener.port, ca, t.signal);
    assert.equal(identity, fixture.source.serverId);
    check({ validatedFile: true, networkRestart: true, verifiedPeer: true });
    phase = 'complete';
  });
