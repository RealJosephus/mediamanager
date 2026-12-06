import { fixtureValue } from '../helpers/required-fixture.ts';


import type { BinaryLike } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { inspect } from 'node:util';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { createRuntime } from '../../src/runtime.js';
import { readInstanceConfiguration } from '../../src/configuration.js';
import { parseConfigurationXml } from './fixtures/configuration/codecs.mts';
import { parseLosslessJson } from '../../src/core/json.js';
import { recordOracle } from '../../tools/validation/oracle.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { configurationValue, configurationJson } from './fixtures/configuration/observations.mts';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestConnectionString } from '../database/postgres-fixture.ts';
import { configurationProject } from './configuration-current.ts';
import { createInstanceFixture } from '../migration/instance-fixture.ts';
import { cloneStoppedInstance } from '../../src/migration/instance-copy.js';
import { discoverInstanceState } from '../../src/migration/instance-state.js';
import { createStatePackage, restoreStatePackage, verifyStatePackage } from '../../src/migration/state-package.js';
import { escapeXml } from '../../src/core/xml.js';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'postgres'];

function encoded(text: string, encoding: string) {
  if (encoding.startsWith('utf-16')) {
    const bytes = Buffer.from(text, 'utf16le'); if (encoding === 'utf-16be') bytes.swap16();
    return Buffer.concat([Buffer.from(encoding === 'utf-16be' ? 'feff' : 'fffe', 'hex'), bytes]);
  }
  const points = [...text].map(value => value.codePointAt(0)), bytes = Buffer.alloc((points.length + 1) * 4);
  if (encoding === 'utf-32be') bytes.writeUInt32BE(0xfeff); else bytes.writeUInt32LE(0xfeff);
  points.forEach((point, index) => encoding === 'utf-32be' ? bytes.writeUInt32BE(point!, (index + 1) * 4) : bytes.writeUInt32LE(point!, (index + 1) * 4));
  return bytes;
}
const xml = (encoding: string, root: string | { ServerName: string; } | { BaseUrl: string; } | { SegmentKeepSeconds: number; } | { UseFileCreationTimeForDateAdded: boolean; } | { SaveImagePathsInNfo: boolean; } | { CustomCss: string; } | { MaxCastMembers: number; }, content: string | { ServerName: string; } | { BaseUrl: string; } | { SegmentKeepSeconds: number; } | { UseFileCreationTimeForDateAdded: boolean; } | { SaveImagePathsInNfo: boolean; } | { CustomCss: string; } | { MaxCastMembers: number; }) => encoded('<?xml version="1.0" encoding="' + encoding + '"?><' + root + '>' + content + '</' + root + '>', encoding);
const hash = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');

test('postgres: all Unicode configuration encodings feed the real runtime, persist startup changes, restart and accept native continuation', { skip: !postgresTestConnectionString }, async t => {
  assert.ok(process.env.MEDIAMANAGER_JELLYFIN_DLL, 'Native configuration continuation requires MEDIAMANAGER_JELLYFIN_DLL and its assembly directory.');
  await fs.access(process.env.MEDIAMANAGER_JELLYFIN_DLL);
  const output = path.join(path.resolve(validationOutputRoot()), 'configuration-runtime'); await fs.mkdir(output);
  const consumers: Array<{ name: string; root: string; filename: string; changes: Record<string, unknown> }> = [], observations: Array<{ name: string; root: string; value: null | import('../../src/core/configuration-contract.js').ConfigurationValues; sha256: string }> = [];
  for (const encoding of ['utf-16le', 'utf-16be', 'utf-32le', 'utf-32be']) await t.test(encoding, async t => {
    const root = path.join(output, encoding), config = path.join(root, 'config'), data = path.join(root, 'data'), plugins = path.join(data, 'plugins', 'configurations');
    await fs.mkdir(config, { recursive: true }); await fs.mkdir(path.join(data, 'data'), { recursive: true }); await fs.mkdir(plugins, { recursive: true });
    await fs.writeFile(path.join(data, 'data', 'device.txt'), 'e5500000000000000000000000000001');
    const files = [
      ['server', path.join(config, 'system.xml'), 'ServerConfiguration', '<ServerName>00123 中文</ServerName><UICulture>en-US</UICulture><MetadataPath>&#xA;&#x9;</MetadataPath><CacheSize>2468</CacheSize><MinResumePct>+005</MinResumePct><TrickplayOptions><Interval>123</Interval><WidthResolutions><int>100</int><int>320</int></WidthResolutions></TrickplayOptions>', { ServerName: 'Native continuation' }],
      ['network', path.join(config, 'network.xml'), 'NetworkConfiguration', '<BaseUrl>unicode/</BaseUrl><EnableRemoteAccess>true</EnableRemoteAccess><InternalHttpPort>18888</InternalHttpPort><LocalNetworkAddresses><string>127.0.0.1</string></LocalNetworkAddresses><AutoDiscovery>false</AutoDiscovery>', { BaseUrl: '/continued' }],
      ['encoding', path.join(config, 'encoding.xml'), 'EncodingOptions', '<EnableSegmentDeletion>true</EnableSegmentDeletion><SegmentKeepSeconds>+0640</SegmentKeepSeconds><DownMixAudioBoost>1E-06</DownMixAudioBoost>', { SegmentKeepSeconds: 641 }],
      ['metadata', path.join(config, 'metadata.xml'), 'MetadataConfiguration', '<UseFileCreationTimeForDateAdded>false</UseFileCreationTimeForDateAdded>', { UseFileCreationTimeForDateAdded: true }],
      ['nfo', path.join(config, 'xbmcmetadata.xml'), 'XbmcMetadataOptions', '<SaveImagePathsInNfo>false</SaveImagePathsInNfo><ReleaseDateFormat>yyyy-MM-dd</ReleaseDateFormat>', { SaveImagePathsInNfo: true }],
      ['branding', path.join(config, 'branding.xml'), 'BrandingOptions', '<CustomCss>café 中文 00123</CustomCss>', { CustomCss: 'Native continued CSS' }],
      ['tmdb', path.join(plugins, 'Jellyfin.Plugin.Tmdb.xml'), 'PluginConfiguration', '<IncludeAdult>true</IncludeAdult><MaxCastMembers>4</MaxCastMembers>', { MaxCastMembers: 7 }],
    ] satisfies [unknown, unknown, unknown, unknown, unknown][];
    for (const [, filename, element, contents] of files) await fs.writeFile(filename, xml(encoding, element, contents));
    const pluginBefore = await Promise.all(files.filter(row => ['tmdb'].includes(row[0])).map(row => fs.readFile(row[1])));
    const errors: unknown[] = [], settings = await readInstanceConfiguration(root, { onError: error => errors.push(error) });
    t.after(() => { t.diagnostic(inspect({ encoding, errors }, { depth: null })); });
    assert.equal(settings.metadataPath, path.join(data, 'metadata')); assert.equal(settings.configuration.CacheSize, 2468);
    assert.equal((settings.configuration.TrickplayOptions as Record<string, unknown>).Interval, 123); assert.deepEqual((settings.configuration.TrickplayOptions as Record<string, unknown>).WidthResolutions, [100, 320]);
    let database = await createPostgresTestDatabase(null, 'config_runtime'), runtime: Awaited<ReturnType<typeof createRuntime>>;
    t.after(async () => { await runtime?.close(); await dropPostgresTestDatabase(database); });
    runtime = await createRuntime({ ...settings, database, onError: error => errors.push(error) });
    await runtime.start();
    const origin = `http://127.0.0.1:${runtime.networkHost.listeners.find(entry => entry.scheme === 'http')!.port}/unicode`;
    assert.equal((await (await fetch(origin + '/System/Info/Public')).json()).ServerName, '00123 中文');
    assert.equal(await (await fetch(origin + '/Branding/Css')).text(), 'café 中文 00123');
    assert.equal((runtime.plugins.get('tmdb').effectiveConfiguration as Record<string, unknown>).IncludeAdult, true); assert.equal((runtime.plugins.get('tmdb').effectiveConfiguration as Record<string, unknown>).MaxCastMembers, 4);
    const response = await fetch(origin + '/Startup/Configuration', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ UICulture: 'en-GB', MetadataCountryCode: 'TW', PreferredMetadataLanguage: 'zh' }) });
    assert.equal(response.status, 204); await runtime.close();
    database = await PostgresDatabase.open({ connectionString: postgresTestConnectionString, schema: database.schemaName });
    const reopened = await readInstanceConfiguration(root); runtime = await createRuntime({ ...reopened, database, onError: error => errors.push(error) });
    await runtime.start();
    assert.equal(runtime.configuration.UICulture, 'en-GB'); assert.equal(runtime.configuration.PreferredMetadataLanguage, 'zh');
    assert.equal(runtime.networkConfiguration.InternalHttpPort, 18888);
    assert.deepEqual(await Promise.all(files.filter(row => ['tmdb'].includes(row[0])).map(row => fs.readFile(row[1]))), pluginBefore);
    await runtime.close();
    for (const [kind, filename, , , changes] of files) {
      consumers.push({ name: encoding + '-' + kind, root: kind, filename, changes });
      const bytes = await fs.readFile(filename); observations.push({ name: encoding + '-' + kind, root: kind, value: parseConfigurationXml(bytes, kind), sha256: hash(bytes) });
    }
  });
  const transfer = await createInstanceFixture(t);
  const metadata = path.join(transfer.directory, '源 metadata & state');
  await fs.mkdir(metadata);
  const asset = Buffer.from([2, 0, 255, 8]);
  await fs.writeFile(path.join(metadata, 'state.bin'), asset);
  const original = xml('utf-16le', 'ServerConfiguration', '<ServerName>实例 🎧</ServerName>'
    + `<MetadataPath>${escapeXml(metadata)}</MetadataPath>`);
  await fs.writeFile(path.join(transfer.root, 'config/system.xml'), original);
  const clone = path.join(transfer.directory, 'clone'), packed = path.join(transfer.directory, 'package');
  const restored = path.join(transfer.directory, 'restored');
  await cloneStoppedInstance({ instanceState: await discoverInstanceState({ instanceRoot: transfer.root }), destination: clone });
  await createStatePackage(await transfer.packageOptions({ destination: packed }));
  await restoreStatePackage(packed, restored);
  for (const [name, destination] of [['instance-clone', clone], ['instance-restore', restored]] satisfies [unknown, unknown][]) {
    const filename = path.join(destination, 'config/system.xml');
    const bytes = await fs.readFile(filename), value = parseConfigurationXml(bytes, 'server');
    assert.equal(value!.MetadataPath, path.join(destination, 'metadata-external'));
    assert.equal(value!.ServerName, '实例 🎧');
    assert.deepEqual(await fs.readFile(path.join(value!.MetadataPath, 'state.bin')), asset);
    consumers.push({ name, root: 'server', filename, changes: { ServerName: 'Native continuation after transfer' } });
    observations.push({ name, root: 'server', value, sha256: hash(bytes) });
  }
  const inputFile = path.join(output, 'native-input.json'); await fs.writeFile(inputFile, configurationJson(consumers), { flag: 'wx' });
  const recording = await recordOracle({ project: configurationProject, output: path.join(output, 'native-continuation'), args: ['consume', inputFile, '{output}/native.json'] });
  const returned = parseLosslessJson((await fs.readFile(path.join(output, 'native-continuation', 'native.json'))).toString('utf8')) as { actualXmlSerializer: boolean; actualContinuedWrite: boolean; results: Array<{ name: string; }> };
  await fs.writeFile(path.join(output, 'proof.json'), configurationJson({ recording, observations, actualNativeReadAndWrite: true }), { flag: 'wx' });
  assert.equal(returned!.actualXmlSerializer, true); assert.equal(returned!.actualContinuedWrite, true); assert.equal(returned!.results.length, 30);
  for (const sample of consumers) {
    const row = (returned!.results.find((row) => row.name === sample.name) as (undefined | { name: string; }) & { value: unknown; reread: unknown }); assert.equal(fixtureValue(row, "accepted"), true, sample.name);
    assert.deepEqual(configurationValue(row.value, (fixtureValue(row, "root") as string)), observations.find(value => value.name === sample.name)!.value, sample.name);
    const bytes = await fs.readFile(sample.filename); assert.deepEqual(parseConfigurationXml(bytes, sample.root), configurationValue(row.reread, (fixtureValue(row, "root") as string)), sample.name);
    for (const [name, value] of Object.entries(sample.changes)) assert.equal(parseConfigurationXml(bytes, sample.root)![name], value, sample.name + '.' + name);
  }
  await verifyStatePackage(packed);
  assert.deepEqual(await fs.readFile(path.join(packed, 'files/config/system.xml')), original);
  assert.deepEqual(await fs.readFile(path.join(transfer.root, 'config/system.xml')), original);
});
