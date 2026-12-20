import { fixtureValue } from '../helpers/required-fixture.ts';

import { testDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import { listeningPort } from '../helpers/listening-port.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import 'node:url';
import { execFile, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { EventEmitter } from 'node:events';
import { readAuthorization } from '../../src/core/authorization.js';
import { skipGuards } from '../../tools/ci/scope.ts';
import { assertIsolatedOutput, repositoryRoot } from '../../tools/validation/paths.ts';
import { describeFile } from '../../tools/validation/file-inputs.ts';
import { fileTestDiagnostics } from '../../tools/validation/file-test-diagnostics.ts';
import { createProcessInspector } from '../../tools/ci/macos-process-identity.ts';
import { minimalToolEnv, nodeCommand } from '../../tools/release/materials.ts';
import { parseSpdxClauses, resolveDependencyLicenseTexts } from '../../tools/release/license-texts.ts';
import { runPublishTargetCli } from '../../tools/publish-target.ts';
import { relocateFileContent, relocatePathString } from '../../tools/compat/relocate-paths.ts';

test('D13A-01: skipGuards ignores non-test objects/destructuring and respects lexical scoping', () => {
  const source = `
    import test from 'node:test';
    const enabled = process.env.MEDIAMANAGER_JELLYFIN_DLL;
    const pagination = { skip: true, limit: 10 };
    function formatQuery(input) {
      const { skip } = input;
      const enabled = false;
      return { skip: !enabled, original: skip };
    }
    const sharedOpts = { skip: !enabled };
    test('outer uses outer const', sharedOpts, () => {
      const enabled = false;
      void enabled;
    });
    test('inline guard', { skip: !process.env.MEDIAMANAGER_TEST_POSTGRES }, t => {
      t.test('nested', { skip: process.platform !== 'linux' }, () => {});
    });
    void pagination; void formatQuery;
  `;
  const guards = skipGuards(source, { MEDIAMANAGER_JELLYFIN_DLL: '<provisioned>', MEDIAMANAGER_TEST_POSTGRES: '<provisioned>' }, 'win32');
  assert.deepEqual(guards.map(g => g.status), ['runs', 'runs', 'skips']);
});

test('D13A-03: assertIsolatedOutput protects native build/instance roots, alist build root, and executable directories', () => {
  const base = path.resolve(os.tmpdir(), 'd13a-03-isolation');
  const env = {
    MEDIAMANAGER_NATIVE_BUILD_ROOT: path.join(base, 'native-build'),
    MEDIAMANAGER_NATIVE_INSTANCE_ROOT: path.join(base, 'native-instance'),
    MEDIAMANAGER_ALIST_BUILD_ROOT: path.join(base, 'alist-build'),
    MEDIAMANAGER_FFMPEG: path.join(base, 'tools-bin', 'ffmpeg.exe'),
    MEDIAMANAGER_BROWSER_EXECUTABLE: path.join(base, 'browser-bin', 'chrome.exe'),
  };
  for (const target of [
    path.join(base, 'native-build', 'out'),
    path.join(base, 'native-instance', 'empty'),
    path.join(base, 'alist-build', 'work'),
    path.join(base, 'tools-bin', 'out'),
    path.join(base, 'browser-bin', 'out'),
  ]) {
    assert.throws(() => assertIsolatedOutput(target, env), /must be outside/u, target);
  }
  // Bare command names (non-absolute) must NOT falsely block unrelated output directories.
  assert.doesNotThrow(() => assertIsolatedOutput(path.join(base, 'unrelated-out'), { MEDIAMANAGER_FFMPEG: 'ffmpeg' }));
});

test('D13A-05: fileTestDiagnostics matches Windows paths case-insensitively', async t => {
  if (process.platform !== 'win32') return;
  const root = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-d13a-05-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const diagRoot = path.join(root, 'diag');
  const repoDir = path.join(root, 'Repo');
  await mkdir(repoDir, { recursive: true });
  const observer = await fileTestDiagnostics(['tests/Sample.test.js'], {
    MEDIAMANAGER_TEST_FILE_DIAGNOSTICS_ROOT: diagRoot,
    MEDIAMANAGER_TEST_REGISTRATION_ROOT: repoDir,
  });
  const emitter = new EventEmitter();
  observer.observe(testDouble<NonNullable<Parameters<typeof observer.observe>[0]>>(emitter));
  emitter.emit('test:pass', { file: path.join(repoDir.toLowerCase(), 'tests', 'sample.test.js'), name: 'ok' });
  await observer.close();
  const manifest = JSON.parse(await readFile(path.join(diagRoot, 'manifest.json'), 'utf8'));
  const events = await readFile(path.join(diagRoot, manifest.files[0].directory, 'events.jsonl'), 'utf8');
  assert.ok(events.includes('test:pass'));
});

test('D13A-06: macOS namedProcesses validates refreshed comm inside atomic identity sandwich', () => {
  let shortCalls = 0;
  const writeShort = (buf: Buffer<ArrayBufferLike>, pid: number, comm: "other" | "Terminal", uid: number) => {
    buf.writeUInt32LE(pid, 0);
    buf.writeUInt32LE(1, 4);
    Buffer.from(comm + '\0').copy(buf, 16);
    buf.writeUInt32LE(uid, 36);
    buf.writeUInt32LE(20, 40);
    return 64;
  };
  const writeUnique = (buf: Buffer<ArrayBufferLike>, uniqueId: number, version: number) => {
    buf.fill(0x11, 0, 16);
    buf.writeBigUInt64LE(BigInt(uniqueId), 16);
    buf.writeBigUInt64LE(1n, 24);
    buf.writeInt32LE(version, 32);
    buf.writeInt32LE(1, 36);
    return 56;
  };
  const inspector = createProcessInspector({
    errno: () => 0,
    listpids: (_type, _arg, buf) => { buf.writeInt32LE(42, 0); return 4; },
    listchildpids: () => 0,
    pidpath: (_pid, buf) => { const bytes = Buffer.from('/usr/bin/other\0'); bytes.copy(buf, 0); return bytes.length - 1; },
    pidinfo: (pid, flavor, _arg, buf) => {
      if (flavor === 17) return writeUnique(buf, 999, 1);
      if (flavor === 13) {
        shortCalls++;
        // First short() call sees 'Terminal', subsequent calls inside identity() see exec'd 'other'!
        return writeShort(buf, pid, shortCalls === 1 ? 'Terminal' : 'other', 501);
      }
      return 0;
    },
  });
  assert.deepEqual(inspector.namedProcesses('Terminal', 501), []);
});

test('D13B-01: import.meta.main executes CLI entrypoint even when launched through a symlink', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-d13b-01-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const linkPath = path.join(dir, 'linked-publish-target.js');
  try {
    await symlink(path.join(repositoryRoot, 'tools', 'publish-target.ts'), linkPath, 'file');
  } catch (error) {
    if (failureProperty(error, 'code') === 'EPERM') {
      // Unprivileged Windows without Developer Mode: verify direct mixed-case invocation still runs.
      const out = await nodeCommand([path.join(repositoryRoot, 'TOOLS', 'publish-target.ts'), '--help'], { cwd: repositoryRoot });
      assert.match(out, /Usage:/u);
      return;
    }
    throw error;
  }
  const out = await nodeCommand([linkPath, '--help'], { cwd: repositoryRoot });
  assert.match(out, /Usage:/u);
});

test('D13B-02 & D13B-05: compound SPDX resolves missing LGPL-3.0 texts and rejects uncovered components', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-d13b-02-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'tools', 'release'), { recursive: true });
  await cp(path.join(repositoryRoot, 'tools', 'release', 'license-materials'), path.join(dir, 'tools', 'release', 'license-materials'), { recursive: true });
  await mkdir(path.join(dir, 'third-party-licenses', 'node_modules', '@img', 'sharp-win32-x64'), { recursive: true });
  const apacheText = 'Apache License\nVersion 2.0, January 2004\n';
  const apacheRel = 'third-party-licenses/node_modules/@img/sharp-win32-x64/LICENSE';
  await writeFile(path.join(dir, apacheRel), apacheText);

  assert.deepEqual(parseSpdxClauses('Apache-2.0 AND LGPL-3.0-or-later'), [['Apache-2.0'], ['LGPL-3.0-or-later']]);
  const sharpWin = {
    path: 'node_modules/@img/sharp-win32-x64', name: '@img/sharp-win32-x64', version: '0.35.4',
    license: 'Apache-2.0 AND LGPL-3.0-or-later', licenses: [apacheRel], licenseTexts: [apacheRel], distribution: {},
  };
  const uncoveredCompound = {
    path: 'node_modules/partial-compound', name: 'partial-compound', version: '1.0.0',
    license: 'Apache-2.0 AND BSD-3-Clause', licenses: [apacheRel], licenseTexts: [apacheRel], distribution: {},
  };
  const missing = await resolveDependencyLicenseTexts(dir, [sharpWin, uncoveredCompound], new Map());
  assert.deepEqual(missing, ['node_modules/partial-compound']);
  assert.ok(sharpWin.licenseTexts.includes('tools/release/license-materials/GPL-3.0.txt'));
  assert.ok(sharpWin.licenseTexts.includes('tools/release/license-materials/LGPL-3.0.txt'));
  assert.ok(sharpWin.licenses.includes('tools/release/license-materials/sharp-libvips-THIRD-PARTY-NOTICES.md'));

  // D13B-05: sourceMaterials includes tests/fixtures/jellyfin-reference/jellyfin-source-package.json.
  const materialsSource = await readFile(path.join(repositoryRoot, 'tools', 'release', 'materials.ts'), 'utf8');
  assert.ok(materialsSource.includes("'tests/fixtures/jellyfin-reference/jellyfin-source-package.json'"));
});

test('D13B-03: minimalToolEnv strips NODE_OPTIONS, NPM_CONFIG_*, npm_execpath, and MEDIAMANAGER_*', () => {
  const filtered = minimalToolEnv({
    PATH: '/usr/bin',
    NODE_OPTIONS: '--require=/tmp/evil.js',
    NPM_CONFIG_REGISTRY: 'https://evil.example',
    npm_config_offline: 'false',
    npm_execpath: '/tmp/fake-npm.js',
    MEDIAMANAGER_POSTGRES: 'postgresql://secret',
    TEMP: '/tmp',
  });
  assert.equal(fixtureValue(filtered, "PATH"), '/usr/bin');
  assert.equal(fixtureValue(filtered, "TEMP"), '/tmp');
  assert.equal('NODE_OPTIONS' in filtered, false);
  assert.equal('NPM_CONFIG_REGISTRY' in filtered, false);
  assert.equal('npm_config_offline' in filtered, false);
  assert.equal('npm_execpath' in filtered, false);
  assert.equal('MEDIAMANAGER_POSTGRES' in filtered, false);
});

test('D13B-06: publish-target redacts libpq, socket, and Windows mixed-case env connection secrets', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-d13b-06-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sourceFile = path.join(dir, 'proposed.json');
  await writeFile(sourceFile, JSON.stringify({
    schemaVersion: 1, instance: dir, postgresUrlEnvironment: 'MY_PG_URL',
    postgresSchema: 'public',
  }));
  let errText = '';
  const code = await runPublishTargetCli(['--source', sourceFile, '--output', path.join(dir, 'out.json')], {
    environment: { my_pg_url: 'host=127.0.0.1 password=super-secret-value dbname=mm' },
    stderr: { write(chunk: string | Uint8Array) { errText += chunk; return true; } },
  });
  assert.equal(code, 1);
  assert.ok(!errText.includes('super-secret-value'), errText);
});

test('D13B-07: tools/plugins.ts rejects traversal IDs and extra positional arguments', () => {
  const env = { ...process.env, MEDIAMANAGER_URL: 'http://127.0.0.1:1///', MEDIAMANAGER_ADMIN_TOKEN: 'tok' };
  for (const args of [['show', '..'], ['show', '.'], ['uninstall', 'foo/bar'], ['list', 'extra']]) {
    const res = spawnSync(process.execPath, [path.join(repositoryRoot, 'tools', 'plugins.ts'), ...args], { env, encoding: 'utf8' });
    assert.notEqual(res.status, 0, JSON.stringify(args));
  }
});

test('the plugin CLI carries an opaque token through the server parser and redacts echoed credentials', async t => {
  const token = 'example + café 25%';
  let received;
  const server = createServer((request, response) => {
    received = readAuthorization(request).Token;
    response.writeHead(400).end('Example request failed. ' + token + ' ' + encodeURIComponent(token));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<Error | undefined>(resolve => server.close(resolve)));
  const env = { ...process.env, MEDIAMANAGER_URL: 'http://127.0.0.1:' + listeningPort(server), MEDIAMANAGER_ADMIN_TOKEN: token };
  const diagnostic = await new Promise<string>((resolve, reject) => {
    execFile(process.execPath, [path.join(repositoryRoot, 'tools/plugins.ts'), 'list'], { env, windowsHide: true },
      (error, _stdout, stderr) => {
        if (error?.code === 1) resolve(stderr);
        else reject(error ?? new Error('The management CLI unexpectedly returned success.'));
      });
  });
  assert.match(diagnostic, /Management request failed \(400\): Example request failed\. \[redacted\] \[redacted\]/u);
  assert.ok(!diagnostic.includes(token) && !diagnostic.includes(encodeURIComponent(token)));
  assert.equal(received, token);
});

test('D13B-09 / D14-05: relocateFileContent preserves valid JSON escaping, segment boundaries, and single-pass semantics', () => {
  const from = path.resolve(os.tmpdir(), 'src-root');
  const to = path.resolve(os.tmpdir(), 'src-root', 'nested');
  const jsonInput = JSON.stringify({
    exact: from,
    child: path.join(from, 'data', 'config.xml'),
    sibling: from + '-sibling/file.txt',
  }, null, 2);
  const relocatedJson = relocateFileContent('settings.json', jsonInput, from, to);
  const parsed = JSON.parse(relocatedJson);
  assert.equal(parsed.exact, to);
  assert.equal(parsed.child, path.join(to, 'data', 'config.xml'));
  assert.equal(parsed.sibling, from + '-sibling/file.txt');
  assert.equal(relocatePathString(from.replaceAll('\\', '/') + '/sub', from, to), to.replaceAll('\\', '/') + '/sub');
});

test('validation file identities reject Unix sockets or external Windows junctions and their containing input tree', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mm-input-'));
  const directory = path.join(root, 'tree');
  const filename = path.join(directory, 'entry');
  const server = createServer();
  t.after(async () => {
    if (server.listening) await new Promise<Error | undefined>(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(directory);
  if (process.platform === 'win32') {
    const target = path.join(root, 'outside');
    await mkdir(target);
    await writeFile(path.join(target, 'input.txt'), 'outside');
    await symlink(target, filename, 'junction');
  } else {
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(filename, resolve));
  }
  const file = await describeFile(filename, { containedLinks: directory });
  assert.equal(file.available, false);
  assert.equal(fixtureValue(file, 'errorCode'), process.platform === 'win32' ? 'UNSUPPORTED_INPUT_LINK' : 'UNSUPPORTED_INPUT_TYPE');
  assert.equal((await describeFile(directory)).available, false);
  assert.equal((await describeFile(directory, { containedLinks: directory })).available, false);
});

test('D13B-11: the syntax checker runs from another cwd and checks tool sources alongside JavaScript', async t => {
  const checkout = await mkdtemp(path.join(os.tmpdir(), 'syntax-check-'));
  t.after(() => rm(checkout, { recursive: true, force: true }));
  for (const dir of ['src', 'packages', 'plugins', 'tools/validation', 'tests/fixtures']) {
    await mkdir(path.join(checkout, dir), { recursive: true });
  }
  await writeFile(path.join(checkout, 'package.json'), '{"type":"module"}');
  for (const name of ['tools/check.ts', 'tools/runtime-paths.ts', 'tools/validation/test-selection.ts']) {
    await cp(path.join(repositoryRoot, name), path.join(checkout, name));
  }
  await writeFile(path.join(checkout, 'tests/fixtures/sample.ts'), Buffer.from([0x47, 0x00, 0xff]));
  const tool = path.join(checkout, 'tools/example.ts');
  await writeFile(tool, 'export const value: number = 1;');
  const check = () => spawnSync(process.execPath, [path.join(checkout, 'tools/check.ts')], {
    cwd: os.tmpdir(), encoding: 'utf8',
  });
  const clean = check();
  assert.equal(clean.status, 0, clean.stderr);
  await writeFile(tool, 'export const value: number = ;');
  const invalid = check();
  assert.equal(invalid.status, 1, invalid.stderr);
  assert.match(invalid.stderr, /example\.ts/u);
});
