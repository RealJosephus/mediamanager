import { currentInputDigest, validCurrentInputReceipt } from '../../tools/validation/input-receipt.ts';
import { requireFixture } from '../helpers/required-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { captureInputIdentity, executionManifestContract, executionManifestReferences } from '../../tools/validation/inputs.ts';
import { dependencyClosure, inventory } from '../../tools/validation/inventory.ts';
import { repositoryRoot } from '../../tools/validation/paths.ts';

const dependencies = await inventory();

interface InputEntry {
  filename: string;
  kind?: string;
  entries?: readonly (Omit<InputEntry, 'filename'> & { name: string })[];
}
type InputProfile = { inputs: { role: string; filename: string }[] };

function describedPaths(entry: Omit<InputEntry, 'filename'> & { filename?: string }, filename = entry.filename): string[] {
  assert.ok(filename);
  return [filename, ...(entry.kind === 'directory' && entry.entries ? entry.entries.flatMap(child => describedPaths(child, path.join(filename, child.name))) : [])];
}

async function assertOracleSourcesProfiled(profile: InputProfile, profileFilename: string) {
  const root = path.dirname(profileFilename);
  const project = profile.inputs.find((input: { role: unknown }) => input.role === 'oracleProject');
  assert.ok(project, 'current profile must identify its oracle project');
  const directory = path.dirname(path.resolve(root, project.filename));
  const enumerated = (await readdir(directory)).filter(name => name.endsWith('.cs')).sort();
  const profiled = profile.inputs.map((input: { filename: string }) => path.resolve(root, input.filename))
    .filter((filename: string) => path.dirname(filename) === directory && filename.endsWith('.cs'))
    .map((filename: string) => path.basename(filename)).sort();
  assert.deepEqual(profiled, enumerated, 'every automatically enumerated oracle source must be profile-pinned');
}

test('metadata search uses a tracked current profile and same-run Native reference instead of historical execution paths', async t => {
  const consumer = 'tests/metadata/search-lookup.test.ts', contract = executionManifestContract(consumer);
  assert.deepEqual(contract, { kind: 'current-oracle',
    manifest: 'tests/metadata/fixtures/metadata-search-lookup/current-profile.json', loader: consumer });
  const profileFilename = path.join(repositoryRoot, contract.manifest);
  const profile = JSON.parse(await readFile(profileFilename, 'utf8'));
  assert.equal(profile.schemaVersion, 1);
  await assertOracleSourcesProfiled(profile, profileFilename);
  const references = executionManifestReferences(contract, profile, profileFilename);
  assert.deepEqual(references.map(reference => path.relative(repositoryRoot, reference.filename).replaceAll('\\', '/')).sort(), [
    'tests/Directory.Build.props',
    'tests/metadata/fixtures/metadata-search-lookup/Oracle.csproj',
    'tests/metadata/fixtures/metadata-search-lookup/Program.cs',
    'tests/metadata/fixtures/metadata-search-lookup/input.json',
  ]);
  assert.ok(references.every(reference => typeof reference.sha256 === 'string' && /^[a-f0-9]{64}$/u.test(reference.sha256)));

  const closure = dependencyClosure(dependencies, [consumer]);
  const testEntry = closure.find(value => value.path === consumer);
  assert.ok(testEntry != null);
  assert.deepEqual(testEntry.services, ['dotnet', 'jellyfinDll', 'postgres']);
  for (const filename of ['tests/helpers/current-oracle.ts', 'tools/validation/oracle.ts']) {
    assert.ok(closure.some(value => value.path === filename), filename);
  }

  const suppliedRoot = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-search-current-'));
  t.after(() => rm(suppliedRoot, { recursive: true, force: true }));
  for (const directory of ['host', 'shared', 'sdk', 'runtime']) await mkdir(path.join(suppliedRoot, directory));
  const dotnet = path.join(suppliedRoot, process.platform === 'win32' ? 'dotnet.exe' : 'dotnet');
  const jellyfinDll = path.join(suppliedRoot, 'runtime', 'jellyfin.dll');
  await writeFile(dotnet, 'same-run dotnet identity');
  await writeFile(jellyfinDll, 'same-run designated Native identity');
  const identity = await captureInputIdentity({ selected: [consumer], dependencies, environment: {},
    preflight: { ready: true, services: [
      { name: 'postgres', available: true, version: 'PostgreSQL 17' },
      { name: 'dotnet', filename: dotnet }, { name: 'jellyfinDll', filename: jellyfinDll },
    ], tools: [] } });
  assert.equal(identity.currentReleaseInputReady, true);
  assert.ok(identity.services.some(service => service.name === 'postgres' && service.available === true));
  const required = (filename: string) => {
    const found = identity.entries.find(value => value.filename === filename);
    assert.ok(found?.required, filename);
    return found;
  };
  required(profileFilename);
  for (const reference of references) {
    const found = required(reference.filename);
    assert.ok(typeof reference.sha256 === 'string' && found.expectedDigests?.includes(reference.sha256), reference.filename);
    assert.equal(found.expectedDigestMatched, true, reference.filename);
    assert.equal(found.bytes, reference.bytes, reference.filename);
  }
  assert.ok(required(dotnet).requiredReasons.includes('service:dotnet'));
  assert.ok(required(jellyfinDll).requiredReasons.includes('service:jellyfinDll'));
  assert.deepEqual(identity.entries.filter(value => value.requiredReasons.some((reason: string) => reason.startsWith(consumer + ':'))
    && path.relative(repositoryRoot, value.filename).replaceAll('\\', '/').startsWith('../')), []);
  assert.ok(!identity.entries.some(value => /(?:mediamanager-validation|[\\/]\.tools[\\/]dotnet|[\\/]jellyfin[\\/]MediaBrowser\.)/iu.test(value.filename)));
  for (const filename of ['native.json', 'provenance.json']) {
    const historical = path.join(path.dirname(profileFilename), filename);
    assert.ok(!identity.entries.flatMap(value => describedPaths(value)).includes(historical));
  }
  assert.equal(validCurrentInputReceipt(identity), true);
  assert.equal(identity.entriesSha256, currentInputDigest(identity));
});

test('parental-rating core and PostgreSQL consumers share one tracked current Native profile without historical execution paths', async t => {
  const cases = [
    'tests/core/parental-rating-unicode.test.ts',
    'tests/database/postgres-rating-unicode.test.ts',
  ];
  const manifest = 'tests/core/fixtures/parental-rating-unicode/current-profile.json';
  const expectedReferences = [
    'tests/Directory.Build.props',
    'tests/core/fixtures/parental-rating-unicode/current/Oracle.csproj',
    'tests/core/fixtures/parental-rating-unicode/current/Program.cs',
    'tests/core/fixtures/parental-rating-unicode/input.json',
  ];
  const suppliedRoot = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-rating-current-'));
  t.after(() => rm(suppliedRoot, { recursive: true, force: true }));
  for (const directory of ['host', 'shared', 'sdk', 'runtime']) await mkdir(path.join(suppliedRoot, directory));
  const dotnet = path.join(suppliedRoot, process.platform === 'win32' ? 'dotnet.exe' : 'dotnet');
  const jellyfinDll = path.join(suppliedRoot, 'runtime', 'jellyfin.dll');
  await writeFile(dotnet, 'same-run dotnet identity');
  await writeFile(jellyfinDll, 'same-run designated Native identity');
  const services = [{ name: 'postgres', available: true, version: 'PostgreSQL 17' },
    { name: 'dotnet', filename: dotnet }, { name: 'jellyfinDll', filename: jellyfinDll }];
  for (const consumer of cases) await t.test(consumer, async () => {
    const contract = executionManifestContract(consumer);
    assert.deepEqual(contract, { kind: 'current-oracle', manifest, loader: consumer });
    const profileFilename = path.join(repositoryRoot, contract.manifest);
    const profile = JSON.parse(await readFile(profileFilename, 'utf8'));
    assert.equal(profile.schemaVersion, 1);
    await assertOracleSourcesProfiled(profile, profileFilename);
    const references = executionManifestReferences(contract, profile, profileFilename);
    assert.deepEqual(references.map(reference => path.relative(repositoryRoot, reference.filename).replaceAll('\\', '/')).sort(),
      expectedReferences);
    const closure = dependencyClosure(dependencies, [consumer]);
    assert.deepEqual(requireFixture(closure.find(value => value.path === consumer), "closure").services, ['dotnet', 'jellyfinDll', 'postgres']);
    for (const filename of ['tests/core/parental-rating-unicode-fixture.ts', 'tests/helpers/current-oracle.ts',
      'tools/validation/oracle.ts']) assert.ok(closure.some(value => value.path === filename), filename);
    const identity = await captureInputIdentity({ selected: [consumer], dependencies, environment: {},
      preflight: { ready: true, services, tools: [] } });
    assert.equal(identity.currentReleaseInputReady, true);
    const required = (filename: string) => {
      const found = identity.entries.find(value => value.filename === filename);
      assert.ok(found?.required, filename);
      return found;
    };
    required(profileFilename);
    for (const reference of references) {
      const found = required(reference.filename);
      assert.ok(typeof reference.sha256 === 'string' && found.expectedDigests?.includes(reference.sha256), reference.filename);
      assert.equal(found.expectedDigestMatched, true, reference.filename);
      assert.equal(found.bytes, reference.bytes, reference.filename);
    }
    assert.ok(required(dotnet).requiredReasons.includes('service:dotnet'));
    assert.ok(required(jellyfinDll).requiredReasons.includes('service:jellyfinDll'));
    assert.deepEqual(identity.entries.filter(value => value.requiredReasons.some((reason: string) => reason.startsWith(consumer + ':'))
      && path.relative(repositoryRoot, value.filename).replaceAll('\\', '/').startsWith('../')), []);
    assert.ok(!identity.entries.some(value => /(?:mediamanager-validation|[\\/]\.tools[\\/]dotnet|[\\/]jellyfin[\\/]MediaBrowser\.)/iu
      .test(value.filename)));
    for (const filename of ['native.json', 'provenance.json']) {
      const historical = path.join(path.dirname(profileFilename), filename);
      assert.ok(!identity.entries.flatMap(value => describedPaths(value)).includes(historical));
    }
    assert.equal(validCurrentInputReceipt(identity), true);
    assert.equal(identity.entriesSha256, currentInputDigest(identity));
  });
});

test('password reset PIN files use a tracked same-run Node-to-Native public-provider identity', async t => {
  const consumer = 'tests/http/password-reset-consumer.test.ts';
  const manifest = 'tests/http/fixtures/password-reset/current-profile.json';
  const expectedReferences = [
    'tests/Directory.Build.props',
    'tests/http/fixtures/password-reset/current-input.json',
    'tests/http/fixtures/password-reset/current/Oracle.csproj',
    'tests/http/fixtures/password-reset/current/Program.cs',
  ];
  const contract = executionManifestContract(consumer);
  assert.deepEqual(contract, { kind: 'current-oracle', manifest, loader: consumer });
  const profileFilename = path.join(repositoryRoot, manifest);
  const profile = JSON.parse(await readFile(profileFilename, 'utf8'));
  assert.equal(profile.schemaVersion, 1);
  await assertOracleSourcesProfiled(profile, profileFilename);
  const references = executionManifestReferences(contract, profile, profileFilename);
  assert.deepEqual(references.map(reference => path.relative(repositoryRoot, reference.filename).replaceAll('\\', '/')).sort(),
    expectedReferences);
  const closure = dependencyClosure(dependencies, [consumer]);
  assert.deepEqual(requireFixture(closure.find(value => value.path === consumer), "closure").services, ['dotnet', 'jellyfinDll']);
  for (const filename of ['src/users/password-reset-service.js', 'tools/validation/oracle.ts']) {
    assert.ok(closure.some(value => value.path === filename), filename);
  }
  const suppliedRoot = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-password-reader-current-'));
  t.after(() => rm(suppliedRoot, { recursive: true, force: true }));
  for (const directory of ['host', 'shared', 'sdk', 'runtime']) await mkdir(path.join(suppliedRoot, directory));
  const dotnet = path.join(suppliedRoot, process.platform === 'win32' ? 'dotnet.exe' : 'dotnet');
  const jellyfinDll = path.join(suppliedRoot, 'runtime', 'jellyfin.dll');
  await writeFile(dotnet, 'same-run dotnet identity');
  await writeFile(jellyfinDll, 'same-run designated Native identity');
  const services = [{ name: 'dotnet', filename: dotnet }, { name: 'jellyfinDll', filename: jellyfinDll }];
  const identity = await captureInputIdentity({ selected: [consumer], dependencies, environment: {},
    preflight: { ready: true, services, tools: [] } });
  assert.equal(identity.currentReleaseInputReady, true);
  const required = (filename: string) => {
    const found = identity.entries.find(value => value.filename === filename);
    assert.ok(found?.required, filename);
    return found;
  };
  required(profileFilename);
  for (const reference of references) {
    const found = required(reference.filename);
    assert.ok(typeof reference.sha256 === 'string' && found.expectedDigests?.includes(reference.sha256), reference.filename);
    assert.equal(found.expectedDigestMatched, true, reference.filename);
    assert.equal(found.bytes, reference.bytes, reference.filename);
  }
  assert.ok(required(dotnet).requiredReasons.includes('service:dotnet'));
  assert.ok(required(jellyfinDll).requiredReasons.includes('service:jellyfinDll'));
  assert.deepEqual(identity.entries.filter(value => value.requiredReasons.some((reason: string) => reason.startsWith(consumer + ':'))
    && path.relative(repositoryRoot, value.filename).replaceAll('\\', '/').startsWith('../')), []);
  assert.ok(!identity.entries.some(value => /(?:mediamanager-validation|[\\/]\.tools[\\/]dotnet|[\\/]jellyfin[\\/]MediaBrowser\.)/iu
    .test(value.filename)));
  const historical = ['consumer.json', 'provenance.json', 'native.json', 'input.json', 'required-inputs.json',
    'Program.cs', 'Oracle.csproj', 'observations.js'].map(filename => path.join(path.dirname(profileFilename), filename));
  const described = identity.entries.flatMap(value => describedPaths(value));
  for (const filename of historical) assert.ok(!described.includes(filename), filename);
  assert.equal(validCurrentInputReceipt(identity), true);
  assert.equal(identity.entriesSha256, currentInputDigest(identity));
});

for (const [consumer, fixture, services, inputPath = 'input.json', additionalInputs = [], oraclePath = 'current/'] of [
  ['tests/http/startup.test.ts', 'tests/http/fixtures/startup', ['dotnet', 'jellyfinDll', 'postgres'],
    'input.json', ['../../startup-current-observations.mts', 'observations.mts']],
  ['tests/core/native-charset.test.ts', 'tests/core/fixtures/native-charset', ['dotnet', 'jellyfinDll']],
  ['tests/core/native-json-encoder.test.ts', 'tests/core/fixtures/native-json-encoder', ['dotnet', 'jellyfinDll']],
  ['tests/library/collection-playlist-resolution.test.ts', 'tests/library/fixtures/collection-playlist-resolution',
    ['dotnet', 'jellyfinDll', 'postgres'], 'current/input.json'],
  ['tests/library/native-item-cache.test.ts', 'tests/library/fixtures/native-item-cache',
    ['dotnet', 'jellyfinDll', 'postgres']],
  ['tests/library/warm-item-deletion.test.ts', 'tests/library/fixtures/warm-item-deletion',
    ['dotnet', 'jellyfinDll', 'postgres'], 'input.json',
    ['../directory-video-delete-items/input.json']],
  ['tests/http/warm-item-deletion.test.ts', 'tests/http/fixtures/warm-item-deletion',
    ['dotnet', 'jellyfinDll', 'postgres']],
  ['tests/metadata/nfo-partial-reader.test.ts', 'tests/metadata/fixtures/nfo-partial-reader',
    ['dotnet', 'jellyfinDll'], 'current/input.json'],
  ['tests/metadata/nfo-scalar-provider.test.ts', 'tests/metadata/fixtures/nfo-scalar-provider',
    ['dotnet', 'jellyfinDll'], 'current/input.json', ['current/layout-input.json']],
  ['tests/consumer-contracts/consumer-readers.test.ts', 'tests/consumer-contracts/fixtures/readers',
    ['dotnet', 'jellyfinDll'], 'current/input.json', ['current/writer-input.json', 'current/timestamp-map-input.json']],
  ['tests/metadata/local-xml-stream.test.ts', 'tests/metadata/fixtures/local-xml-save-current',
    ['dotnet', 'jellyfinDll'], 'input.json', [], ''],
  ['tests/library/movie-similar.test.ts', 'tests/library/fixtures/movie-similar',
    ['dotnet', 'jellyfinDll', 'postgres'], 'current/input.json'],
  ['tests/library/postgres-collection-maintenance.test.ts', 'tests/library/fixtures/collection-source',
    ['dotnet', 'jellyfinDll', 'postgres'], 'current/input.json'],
  ['tests/library/book-photo-global.test.ts', 'tests/library/fixtures/book-photo-global',
    ['dotnet', 'jellyfinDll', 'postgres'], 'current/input.json', [
      'current/NativeScanHost.cs', 'current/BookPhotoProviders.cs',
      ...['cover.png', 'plain-photo.jpg', 'rich-photo.jpg', 'oriented-photo.jpg', 'invalid-photo.jpg',
        'epub-positive.epub', 'epub-standard-slashes.epub', 'epub-malformed.epub'].map(name => 'current/assets/' + name),
    ]],
  ['tests/core/server-identity.test.ts', 'tests/core/fixtures/server-identity',
    ['dotnet', 'jellyfinDll'], 'current/input.json', ['current-consumer/Program.cs', 'current-consumer/Oracle.csproj',
      'current/FileSharingProbe.cs', 'current/observations.mts', '../../native-file-holder.ts']],
  ['tests/core/server-identity-runtime.test.ts', 'tests/core/fixtures/server-identity',
    ['dotnet', 'jellyfinDll', 'postgres'], 'current/input.json', ['current-consumer/Program.cs', 'current-consumer/Oracle.csproj',
      'current/FileSharingProbe.cs', 'current/observations.mts', '../../native-file-holder.ts']],
  ['tests/users/native-guid-contract.test.ts', 'tests/users/fixtures/guid-contract',
    ['dotnet', 'jellyfinDll', 'postgres'], 'current/input.json'],
  ['tests/core/configuration-xml.test.ts', 'tests/core/fixtures/configuration',
    ['dotnet', 'jellyfinDll'], 'current/input.json', ['current/FileSharingProbe.cs', '../../native-file-holder.ts']],
  ['tests/core/configuration-file.test.ts', 'tests/core/fixtures/configuration',
    ['dotnet', 'jellyfinDll'], 'current/input.json', ['current/FileSharingProbe.cs', '../../native-file-holder.ts']],
  ['tests/core/configuration-runtime.test.ts', 'tests/core/fixtures/configuration',
    ['dotnet', 'jellyfinDll', 'postgres'], 'current/input.json', ['current/FileSharingProbe.cs', '../../native-file-holder.ts']],
  ['tests/http/api-keys.test.ts', 'tests/http/fixtures/api-keys',
    ['dotnet', 'jellyfinDll', 'postgres'], 'current/input.json'],
  ['tests/http/collections.test.ts', 'tests/http/fixtures/collections',
    ['dotnet', 'jellyfinDll', 'postgres'], 'current/input.json'],
  ['tests/http/library-structure.test.ts', 'tests/http/fixtures/library-structure-current',
    ['dotnet', 'jellyfinDll'], 'input.json', ['observations.mts'], ''],
  ['tests/http/password-reset.test.ts', 'tests/http/fixtures/password-reset-http-current',
    ['dotnet', 'jellyfinDll', 'postgres'], 'input.json', ['observations.mts', '../../password-reset-current-observations.mts'], ''],
  ['tests/http/quick-connect.test.ts', 'tests/http/fixtures/quick-connect-current',
    ['dotnet', 'jellyfinDll'], 'input.json', ['Direct.cs'], ''],
  ['tests/http/quick-connect-runtime.test.ts', 'tests/http/fixtures/quick-connect-current',
    ['dotnet', 'jellyfinDll', 'postgres'], 'input.json', ['Direct.cs'], ''],
  ['tests/metadata/playlist-items.test.ts', 'tests/metadata/fixtures/playlist-items-current',
    ['dotnet', 'jellyfinDll', 'postgres'], 'input.json', [], ''],
  ['tests/metadata/local-xml-provider.test.ts', 'tests/metadata/fixtures/local-xml-provider',
    ['dotnet', 'jellyfinDll', 'postgres'], 'current/input.json', ['current/layout-input.json', 'current/layout-comparison.json']],
  ['tests/metadata/nfo-episode-blocks.test.ts', 'tests/metadata/fixtures/nfo-episode-blocks',
    ['dotnet', 'jellyfinDll'], 'current/input.json', ['current/layout-input.json', 'current/layout-comparison.json']],
  ['tests/consumer-contracts/date-roundtrip.test.ts', 'tests/consumer-contracts/fixtures/date-roundtrip-current',
    ['dotnet', 'jellyfinDll', 'nativeInstance', 'postgres'], 'input.json',
    ['node-host.mts', 'scenario.mts', '../../../images/fixtures/processor/single.png'], ''],
] as const) test(`${consumer} binds the current native reader and its declared scenario`, async t => {
  const manifest = fixture + '/current-profile.json';
  const contract = executionManifestContract(consumer);
  assert.deepEqual(contract, { kind: 'current-oracle', manifest, loader: consumer });
  const profileFilename = path.join(repositoryRoot, manifest);
  const profile = JSON.parse(await readFile(profileFilename, 'utf8'));
  await assertOracleSourcesProfiled(profile, profileFilename);
  const references = executionManifestReferences(contract, profile, profileFilename);
  assert.deepEqual(references.map(value => path.relative(repositoryRoot, value.filename).replaceAll('\\', '/')).sort(), [
    'tests/Directory.Build.props', fixture + '/' + oraclePath + 'Oracle.csproj', fixture + '/' + oraclePath + 'Program.cs', fixture + '/' + inputPath,
    ...additionalInputs.map(filename => fixture + '/' + filename),
  ].map(filename => path.posix.normalize(filename)).sort());
  const closure = dependencyClosure(dependencies, [consumer]);
  assert.deepEqual(requireFixture(closure.find(value => value.path === consumer), "closure").services, services);
  const root = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-reader-current-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const directory of ['host', 'shared', 'sdk', 'runtime']) await mkdir(path.join(root, directory));
  const dotnet = path.join(root, process.platform === 'win32' ? 'dotnet.exe' : 'dotnet');
  const jellyfinDll = path.join(root, 'runtime', 'jellyfin.dll');
  await writeFile(dotnet, 'same-run dotnet identity');
  await writeFile(jellyfinDll, 'same-run designated Native identity');
  const identity = await captureInputIdentity({ selected: [consumer], dependencies, environment: {},
    preflight: { ready: true, tools: [], services: [{ name: 'postgres', available: true, version: 'PostgreSQL 17' },
      { name: 'dotnet', filename: dotnet }, { name: 'jellyfinDll', filename: jellyfinDll }] } });
  assert.equal(identity.currentReleaseInputReady, true);
  for (const reference of references) {
    const found = identity.entries.find(value => value.filename === reference.filename);
    assert.ok(found?.required && found.expectedDigestMatched, reference.filename);
    assert.ok(typeof reference.sha256 === 'string' && found.expectedDigests?.includes(reference.sha256), reference.filename);
  }
  const described = identity.entries.flatMap(value => describedPaths(value));
  for (const filename of ['native.json', 'provenance.json', ...(oraclePath ? ['Program.cs', 'Oracle.csproj'] : [])]) {
    assert.ok(!described.includes(path.join(path.dirname(profileFilename), filename)), filename);
  }
  assert.equal(validCurrentInputReceipt(identity), true);
});

test('deletion HTTP, PostgreSQL and DTO consumers use tracked current profiles without historical execution paths', async t => {
  const cases = [{
    consumer: 'tests/http/item-deletion.test.ts',
    manifest: 'tests/http/fixtures/item-deletion/current-profile.json',
    services: ['dotnet', 'jellyfinDll'],
    references: [
      'tests/Directory.Build.props',
      'tests/http/fixtures/item-deletion/CurrentApiRegistration.cs',
      'tests/http/fixtures/item-deletion/CurrentOracle.csproj',
      'tests/http/fixtures/item-deletion/Program.cs',
      'tests/http/fixtures/item-deletion/input.json',
    ],
  }, {
    consumer: 'tests/http/item-deletion-postgres.test.ts',
    manifest: 'tests/http/fixtures/item-deletion/current-profile.json',
    services: ['dotnet', 'jellyfinDll', 'postgres'],
    references: [
      'tests/Directory.Build.props',
      'tests/http/fixtures/item-deletion/CurrentApiRegistration.cs',
      'tests/http/fixtures/item-deletion/CurrentOracle.csproj',
      'tests/http/fixtures/item-deletion/Program.cs',
      'tests/http/fixtures/item-deletion/input.json',
    ],
  }, {
    consumer: 'tests/library/delete-dto-permission.test.ts',
    manifest: 'tests/library/fixtures/delete-dto-permission/current-profile.json',
    services: ['dotnet', 'jellyfinDll'],
    references: [
      'tests/Directory.Build.props',
      'tests/library/fixtures/delete-dto-permission/Controls.cs',
      'tests/library/fixtures/delete-dto-permission/CurrentOracle.csproj',
      'tests/library/fixtures/delete-dto-permission/Program.cs',
      'tests/library/fixtures/delete-dto-permission/input.json',
    ],
  }];
  const suppliedRoot = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-delete-current-'));
  t.after(() => rm(suppliedRoot, { recursive: true, force: true }));
  for (const directory of ['host', 'shared', 'sdk', 'runtime']) await mkdir(path.join(suppliedRoot, directory));
  const dotnet = path.join(suppliedRoot, process.platform === 'win32' ? 'dotnet.exe' : 'dotnet');
  const jellyfinDll = path.join(suppliedRoot, 'runtime', 'jellyfin.dll');
  await writeFile(dotnet, 'same-run dotnet identity');
  await writeFile(jellyfinDll, 'same-run designated Native identity');
  const services = [{ name: 'postgres', available: true, version: 'PostgreSQL 17' },
    { name: 'dotnet', filename: dotnet }, { name: 'jellyfinDll', filename: jellyfinDll }];
  for (const expected of cases) await t.test(expected.consumer, async () => {
    const contract = executionManifestContract(expected.consumer);
    assert.deepEqual(contract, { kind: 'current-oracle', manifest: expected.manifest, loader: expected.consumer });
    const profileFilename = path.join(repositoryRoot, contract.manifest);
    const profile = JSON.parse(await readFile(profileFilename, 'utf8'));
    assert.equal(profile.schemaVersion, 1);
    await assertOracleSourcesProfiled(profile, profileFilename);
    const references = executionManifestReferences(contract, profile, profileFilename);
    assert.deepEqual(references.map(reference => path.relative(repositoryRoot, reference.filename).replaceAll('\\', '/')).sort(),
      expected.references);
    const closure = dependencyClosure(dependencies, [expected.consumer]);
    assert.deepEqual(requireFixture(closure.find(value => value.path === expected.consumer), "closure").services, expected.services);
    for (const filename of ['tests/helpers/current-oracle.ts', 'tools/validation/oracle.ts']) {
      assert.ok(closure.some(value => value.path === filename), filename);
    }
    const identity = await captureInputIdentity({ selected: [expected.consumer], dependencies, environment: {},
      preflight: { ready: true, services, tools: [] } });
    assert.equal(identity.currentReleaseInputReady, true);
    const required = (filename: string) => {
      const found = identity.entries.find(value => value.filename === filename);
      assert.ok(found?.required, filename);
      return found;
    };
    required(profileFilename);
    for (const reference of references) {
      const found = required(reference.filename);
      assert.ok(typeof reference.sha256 === 'string' && found.expectedDigests?.includes(reference.sha256), reference.filename);
      assert.equal(found.expectedDigestMatched, true, reference.filename);
      assert.equal(found.bytes, reference.bytes, reference.filename);
    }
    assert.ok(required(dotnet).requiredReasons.includes('service:dotnet'));
    assert.ok(required(jellyfinDll).requiredReasons.includes('service:jellyfinDll'));
    assert.deepEqual(identity.entries.filter(value => value.requiredReasons
      .some((reason: string) => reason.startsWith(expected.consumer + ':'))
      && path.relative(repositoryRoot, value.filename).replaceAll('\\', '/').startsWith('../')), []);
    assert.ok(!identity.entries.some(value => /(?:mediamanager-validation|[\\/]\.tools[\\/]dotnet)/iu.test(value.filename)));
    for (const filename of ['native.json', 'provenance.json']) {
      const historical = path.join(path.dirname(profileFilename), filename);
      assert.ok(!identity.entries.flatMap(value => describedPaths(value)).includes(historical));
    }
    assert.equal(validCurrentInputReceipt(identity), true);
    assert.equal(identity.entriesSha256, currentInputDigest(identity));
  });
});

