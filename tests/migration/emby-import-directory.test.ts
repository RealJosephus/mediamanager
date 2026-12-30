
import assert from 'node:assert/strict';
import { chmod, mkdir, open, readFile, readdir, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { setHostFileTimes } from '@mediamanager/plugin-sdk/storage/host-file-times';
import { exchange } from '../../src/migration/emby/exchange.js';
import type { ExchangeReport } from '../../src/migration/emby/exchange-contracts.js';
import { mergeAssets } from '../../src/migration/emby/files.js';
import { toBlob } from '../../src/migration/emby/format.js';
import { readIdentityMap, readIdentityOverrides } from '../../src/migration/emby/identity-map.js';
import { exchangeFixture, exchangeId, stoppedEmby } from './emby-exchange-fixture.ts';

test('Emby account overrides seal a complete identity map', () => {
  const users = { [exchangeId(1)]: exchangeId(2) };
  assert.deepEqual(readIdentityOverrides({ users }), { items: {}, users });
  assert.throws(() => readIdentityMap({ users }), /Expected a GUID mapping for items/u);
  assert.throws(() => readIdentityOverrides({ users, items: null }), /Expected a GUID mapping for items/u);
});

test('Emby imports and returns metadata root, directory and file permissions and modification times', async t => {
  const f = await exchangeFixture(t);
  f.emby.prepare("INSERT INTO MediaItems(Id,guid,type,Name) VALUES(1,?,5,'Movie')").run(toBlob(exchangeId(1)));
  const source = await stoppedEmby(f);
  const metadata = path.join(source, 'metadata'), directory = path.join(metadata, 'custom-posters');
  const stamp = new Date('2022-03-04T00:00:00Z');
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'poster.txt'), 'cover');
  if (process.platform === 'linux') {
    await writeFile(path.join(directory, 'marked-cover'), 'alternate');
    await chmod(path.join(directory, 'marked-cover'), 0o1640);
    await writeFile(path.join(source, 'ordinary-instance-file'), 'instance');
    await chmod(path.join(source, 'ordinary-instance-file'), 0o4750);
  }
  const members = (root: string) => [root, path.join(root, 'custom-posters'), path.join(root, 'custom-posters', 'poster.txt')];
  async function setAttributes(root: string, modes: number[], date: Date) {
    for (const [index, name] of members(root).entries()) {
      await chmod(name, modes[index]);
      await utimes(name, date, date);
    }
  }
  async function attributes(root: string) {
    return Promise.all(members(root).map(async name => {
      const info = await stat(name, { bigint: true });
      return [Number(info.mode & 0o777n), info.mtimeNs / 1000n];
    }));
  }
  await setAttributes(metadata, [0o750, 0o750, 0o640], stamp);
  const result = await exchange({ direction: 'import', source, output: path.join(f.directory, 'manager') });
  const imported = path.join(result.output, 'data', 'metadata');
  assert.deepEqual(await attributes(imported), await attributes(metadata));
  const updated = new Date('2025-02-02T03:04:05.125Z');
  await setAttributes(imported, [0o700, 0o700, 0o600], updated);
  const returned = await exchange({ direction: 'export', source: result.output, output: path.join(f.directory, 'returned') });
  assert.equal(returned.conflicts, 0);
  const outbound = path.join(returned.output, 'metadata');
  assert.equal(await readFile(members(outbound)[2], 'utf8'), 'cover');
  assert.deepEqual(await attributes(outbound), await attributes(imported));
  if (process.platform !== 'win32') assert.deepEqual((await attributes(outbound)).map(([mode]) => mode), [0o700, 0o700, 0o600]);
  if (process.platform === 'linux') {
    assert.equal((await stat(path.join(outbound, 'custom-posters', 'marked-cover'))).mode & 0o7777, 0o1640);
    assert.equal((await stat(path.join(returned.output, 'ordinary-instance-file'))).mode & 0o7777, 0o750);
  }
});

async function checkResumedPublication(t: test.TestContext, checkVersion: boolean) {
  const fixture = await exchangeFixture(t);
  const source = await stoppedEmby(fixture), output = path.join(fixture.directory, 'manager');
  const input = path.join(source, 'metadata', 'poster.txt');
  const stamp = new Date('2022-07-08T10:11:12Z'), changed = new Date('2025-08-09T12:13:14Z');
  await mkdir(path.dirname(input), { recursive: true });
  await writeFile(input, 'ordinary poster');
  await utimes(input, stamp, stamp);
  const args = { direction: 'import' as const, source, output };
  await assert.rejects(exchange({ ...args, afterDatabaseCommit() { throw new Error('Pause before publication'); } }), /Pause before publication/);
  const work = (await readdir(fixture.directory, { withFileTypes: true })).find(entry => entry.isDirectory() && entry.name.startsWith('.mm-exchange-'));
  const relative = path.join('data', 'metadata', 'poster.txt');
  const target = path.join(fixture.directory, work!.name, 'build', 'target');
  const staged = path.join(target, relative);
  if (checkVersion) {
    const receipt = path.join(fixture.directory, work!.name, 'ready.json');
    const original = await readFile(receipt, 'utf8'), saved = JSON.parse(original);
    assert.equal(saved.sealVersion, 1);
    await writeFile(receipt, JSON.stringify({ ...saved, sealVersion: 99 }));
    await assert.rejects(exchange(args), /Unknown prepared migration seal version/u);
    await assert.rejects(stat(output), { code: 'ENOENT' });
    for (const change of [{ operationId: '' }, { operationId: 'ref' }, { targetHash: 'invalid' },
      { result: { ...saved.result, output: source } }, { result: { ...saved.result, report: staged } },
      { result: { ...saved.result, changes: -1 } }, { result: { ...saved.result, conflicts: saved.result.issues + 1 } }]) {
      await writeFile(receipt, JSON.stringify({ ...saved, ...change }));
      await assert.rejects(exchange(args), /Invalid prepared migration (record|result)/u);
      await assert.rejects(stat(output), { code: 'ENOENT' });
      assert.equal(await readFile(staged, 'utf8'), 'ordinary poster');
    }
    await writeFile(receipt, original);
  }
  assert.equal((await stat(staged)).mtimeMs, stamp.getTime());
  await utimes(staged, changed, changed);
  await assert.rejects(exchange(args), /Prepared migration files have changed/u);
  await assert.rejects(stat(output), { code: 'ENOENT' });
  await utimes(staged, stamp, stamp);
  await exchange(args);
  assert.equal((await stat(path.join(output, relative))).mtimeMs, stamp.getTime());
  assert.equal(await readFile(path.join(output, relative), 'utf8'), 'ordinary poster');
}

test('a late edit to detached artwork or the stopped catalog blocks publication before PostgreSQL writes', async t => {
  const fixture = await exchangeFixture(t);
  const source = await stoppedEmby(fixture);
  const metadataRoot = path.join(fixture.directory, 'detached'), output = path.join(fixture.directory, 'new');
  await mkdir(metadataRoot);
  const poster = path.join(metadataRoot, 'poster.jpg');
  await writeFile(poster, 'original');
  let published = false;
  for (const edit of [() => writeFile(poster, 'changed during import'), async () => {
    const changed = new Date('2024-02-01T10:00:00Z');
    await utimes(path.join(source, 'data/users.db'), changed, changed);
  }]) {
    await assert.rejects(exchange({ direction: 'import', source, output, metadataRoot,
      async prepareTarget() { await edit(); return null; },
      finishTarget() { published = true; },
    }), /changed during conversion/);
    assert.equal(published, false);
    await assert.rejects(stat(output), { code: 'ENOENT' });
  }
  await exchange({ direction: 'import', source, output, metadataRoot });
  assert.equal(await readFile(path.join(output, 'data/metadata/poster.jpg'), 'utf8'), 'changed during import');
});

test('resumed Emby publication protects the timestamp of already sealed metadata', t => checkResumedPublication(t, false));
test('a resumed exchange rejects an unknown publication seal before publishing', t => checkResumedPublication(t, true));

test('independent metadata attributes merge and divergent times remain in conflict on the reverse trip', async t => {
  const { directory } = await exchangeFixture(t);
  const left = path.join(directory, 'left'), right = path.join(directory, 'right');
  const file = (root: string) => path.join(root, 'poster');
  await mkdir(left);
  await writeFile(file(left), 'poster');
  await chmod(file(left), 0o640);
  const issues: Parameters<ExchangeReport>[] = [];
  const report: ExchangeReport = (...issue) => { issues.push(issue); };
  const options = { attributes: true };
  const base = await mergeAssets(left, right, undefined, undefined, report, options);
  await chmod(file(left), 0o600);
  const first = new Date('2024-01-02T00:00:00Z');
  await writeFile(file(right), 'updated poster');
  await utimes(file(right), first, first);
  const forward = await mergeAssets(left, right, base.source, base.target, report, options);
  assert.equal(await readFile(file(right), 'utf8'), 'updated poster');
  assert.equal((await stat(file(right))).mode & 0o777, (await stat(file(left))).mode & 0o777);
  assert.equal((await stat(file(right))).mtimeMs, first.getTime());
  const reverse = await mergeAssets(right, left, forward.target, forward.source, report, options);
  assert.equal(await readFile(file(left), 'utf8'), 'updated poster');
  assert.equal((await stat(file(left))).mtimeMs, first.getTime());
  assert.equal((await stat(file(right))).mode & 0o777, (await stat(file(left))).mode & 0o777);
  assert.equal(issues.length, 0);
  const second = new Date('2025-02-01T00:00:00Z'), third = new Date('2025-03-01T00:00:00Z');
  await utimes(file(left), second, second);
  await utimes(file(right), third, third);
  const held = await mergeAssets(left, right, reverse.target, reverse.source, report, options);
  await mergeAssets(right, left, held.target, held.source, report, options);
  assert.deepEqual(issues.map(issue => issue.slice(0, 4)), Array(2).fill(['conflict', 'asset', 'poster', 'mtimeUs']));
  assert.equal((await stat(file(left))).mtimeMs, second.getTime());
  assert.equal((await stat(file(right))).mtimeMs, third.getTime());
});

test('metadata receipts retain concurrent timestamp changes until both endpoints agree', async t => {
  const { directory } = await exchangeFixture(t);
  const left = path.join(directory, 'left'), right = path.join(directory, 'right');
  await mkdir(left);
  await writeFile(path.join(left, 'poster'), 'cover');
  const issues: Parameters<ExchangeReport>[] = [];
  const report: ExchangeReport = (...issue) => { issues.push(issue); };
  const options = { attributes: true };
  const base = await mergeAssets(left, right, undefined, undefined, report, options);
  const older = new Date('2023-04-01T00:00:00Z'), newer = new Date('2024-04-01T00:00:00Z');
  await utimes(path.join(left, 'poster'), older, older);
  await utimes(path.join(right, 'poster'), newer, newer);
  const first = await mergeAssets(left, right, base.source, base.target, report, options);
  const second = await mergeAssets(right, left, first.target, first.source, report, options);
  assert.deepEqual(issues.map(issue => issue.slice(0, 4)), Array(2).fill(['conflict', 'asset', 'poster', 'mtimeUs']));
  assert.equal((await stat(path.join(left, 'poster'))).mtimeMs, older.getTime());
  assert.equal((await stat(path.join(right, 'poster'))).mtimeMs, newer.getTime());
  await utimes(path.join(left, 'poster'), newer, newer);
  issues.length = 0;
  const agreed = await mergeAssets(left, right, second.target, second.source, report, options);
  assert.deepEqual(issues, []);
  assert.deepEqual(agreed.source.attributes!.poster, agreed.target.attributes!.poster);
});

test('metadata round trips preserve adjacent microseconds and report one-microsecond edits in both directions', async t => {
  const { directory } = await exchangeFixture(t);
  async function setMicros(name: string, us: bigint) {
    const file = process.platform === 'win32' ? null : await open(name, 'r');
    try { await setHostFileTimes(file?.fd, name, us * 1000n); }
    finally { await file?.close(); }
    assert.equal((await stat(name, { bigint: true })).mtimeNs / 1000n, us);
  }
  const options = { attributes: true }, start = 1764500000000000n;
  for (let i = 0; i < 40; i++) {
    const left = path.join(directory, 'source-' + i), right = path.join(directory, 'target-' + i);
    await mkdir(left);
    const sourceFile = path.join(left, 'poster'), targetFile = path.join(right, 'poster');
    await writeFile(sourceFile, 'cover');
    const us = start + BigInt(i), issues: unknown[] = [], report = (...issue: unknown[]) => issues.push(issue.slice(0, 4));
    await setMicros(sourceFile, us); await setMicros(left, us);
    const base = await mergeAssets(left, right, undefined, undefined, report, options);
    for (const [name, file] of [['', right], ['poster', targetFile]] satisfies [unknown, unknown][]) {
      const actual = (await stat(file, { bigint: true })).mtimeNs / 1000n;
      assert.equal(actual, us);
      assert.equal(base.target.attributes![name].mtimeUs, String(actual));
    }
    await setMicros(sourceFile, us + 10n); await setMicros(targetFile, us + 11n);
    const held = await mergeAssets(left, right, base.source, base.target, report, options);
    await mergeAssets(right, left, held.target, held.source, report, options);
    assert.deepEqual(issues, Array(2).fill(['conflict', 'asset', 'poster', 'mtimeUs']), String(us));
    assert.equal((await stat(sourceFile, { bigint: true })).mtimeNs / 1000n, us + 10n);
    assert.equal((await stat(targetFile, { bigint: true })).mtimeNs / 1000n, us + 11n);
  }
});
