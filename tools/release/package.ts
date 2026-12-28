import { isCliEntry } from '../cli-entry.ts';
import { cp, lstat, mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { copyRegular, createReleaseDirectory, deliverySkip, dependencyMaterials, dependencySkip, fileIdentity,
  gitCommand, inside, install, json, minimalToolEnv, nodeCommand, npmCli, removeOwned, sourceMaterials, tree, verifyFiles, writeJson } from './materials.ts';
import { buildRuntime } from '../build.ts';
import { runtimePath } from '../runtime-paths.ts';

export async function cleanCandidate(root: string, generated: Set<unknown>, delivery?: string) {
  const status = await gitCommand(['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: root });
  for (const change of status.split('\0').filter(Boolean)) {
    const name = change.slice(3);
    if (!change.startsWith('?? ') || !generated.has(name)) return false;
  }
  if (!delivery) return true;
  root = await realpath(root);
  for (const name of generated) {
    const filename = path.join(root, (name as string));
    const info = await lstat(filename).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!info) continue; // An in-place build is optional when packaging a clean checkout.
    if (!info.isFile() || await realpath(filename) !== filename) return false;
    const [local, built] = await Promise.all([fileIdentity(filename), fileIdentity(path.join(delivery, (name as string)))]);
    if (local.sha256 !== built.sha256) return false;
  }
  return true;
}

export async function includeWebClient(build: string, output: string) {
  const { clientRevision, target, variant, members, webEngine, build: evidence } = await json(path.join(build, 'build-manifest.json'));
  const engine = webEngine?.path;
  if (target !== 'web' || variant !== 'pwa' || typeof clientRevision !== 'string' ||
    !/^[0-9a-f]{40}$/.test(clientRevision) || evidence?.commit !== clientRevision ||
    typeof engine !== 'string' || !/^engine\/[\w-]+$/.test(engine) ||
    !['index.html', 'manifest.webmanifest', 'sw.js', engine + '/avplayer/avplayer.js'].every(name => members?.[name]?.bytes > 0) ||
    !Object.keys(webEngine.modules ?? {}).some(key => /^decode\/.+\.wasm$/.test(key))) {
    throw new Error('Expected the verified Web Client including its playback engine.');
  }
  for (const key of Object.keys(webEngine.modules)) {
    const module = webEngine.modules[key], member = members[engine + '/' + key];
    if (module?.file !== key || !member?.bytes || member.bytes !== module.bytes || member.sha256 !== module.sha256)
      throw new Error('Web Client codec differs from the engine inventory.');
  }
  if (!(await lstat(path.join(build, 'dist'))).isDirectory()) throw new Error('Expected a Web Client distribution directory.');
  const source = await realpath(path.join(build, 'dist'));
  const rows = await tree(source);
  if (rows.length !== Object.keys(members).length || rows.some(row => row.kind || !Object.hasOwn(members, row.path)
    || row.bytes !== members[row.path].bytes || row.sha256 !== members[row.path].sha256))
    throw new Error('Web Client files differ from the build manifest.');
  const destination = path.join(output, 'web');
  await mkdir(destination);
  await copyRegular(source, destination, rows.map(row => row.path));
  await verifyFiles(destination, rows);
  await copyRegular(build, path.join(output, 'client-materials'), ['build-manifest.json']);
  return { clientRevision, files: rows.length, sourceArtifact: 'mediamanager-client-web-pwa' };
}

export async function packageRelease(root: string, output: string) {
  root = await realpath(root); output = path.resolve(output);
  inside(path.join(root, '.test-output'), output);
  const commit = (await gitCommand(['rev-parse', 'HEAD'], { cwd: root })).trim();
  const gitTree = (await gitCommand(['rev-parse', commit + '^{tree}'], { cwd: root })).trim();
  const sourceFiles = (await gitCommand(['ls-files', '-z'], { cwd: root })).split('\0').filter(Boolean).sort();
  const generated = new Set(sourceFiles.map(runtimePath).filter((value): value is NonNullable<typeof value> => Boolean(value)));
  if (!await cleanCandidate(root, generated)) {
    throw new Error('Commit the candidate before packaging it.');
  }
  const temporaryParent = await createReleaseDirectory(root, output);
  const work = path.join(temporaryParent, 'release-build-' + randomUUID()); await mkdir(work);
  let published = false, failed = false, primary;
  try {
    await copyRegular(root, output, sourceFiles);
    await buildRuntime(root, { destination: output, tracked: sourceFiles });
    if (!process.env.MEDIAMANAGER_WEB_BUILD) throw new Error('A verified Web Client build is required.');
    const webClient = await includeWebClient(await realpath(process.env.MEDIAMANAGER_WEB_BUILD), output);
    const cache = path.join(work, 'cache');
    const npmVersion = await install(output, cache, path.join(work, 'config'));
    const releaseLock = await json(path.join(output, 'package-lock.json'));
    const proxy = releaseLock.packages['node_modules/@mediamanager/proxy'];
    // Read the archive installed from main out of this build's isolated npm cache.
    const [archive]: { name: string; version: string; integrity: string }[] = JSON.parse(await nodeCommand([
      await npmCli(), 'pack', proxy.resolved, '--offline', '--dry-run', '--json', '--ignore-scripts',
      '--cache', cache, '--userconfig', path.join(work, 'config', 'npmrc'),
      '--globalconfig', path.join(work, 'config', 'global-npmrc'),
    ], { cwd: work, env: minimalToolEnv(process.env) }));
    if (archive?.name !== '@mediamanager/proxy' || archive.version !== proxy.version) {
      throw new Error('The cached proxy archive differs from the installed package.');
    }
    proxy.integrity = archive.integrity;
    const cacheOutput = path.join(output, 'dependency-cache');
    await cp(cache, cacheOutput, { recursive: true, filter: filename => path.basename(filename) !== '_logs' });
    const cacheFiles = await tree(output, 'dependency-cache');
    const dependencies = await dependencyMaterials(output, releaseLock, cacheFiles);
    if (dependencies.unavailableLicenseTexts.length > 0) {
      throw new Error('Release has unresolved dependency license texts: ' + dependencies.unavailableLicenseTexts.join(', '));
    }
    const installedFiles = await tree(output, 'node_modules', dependencySkip);
    const files = await tree(output, '', deliverySkip);
    const sources = await sourceMaterials(output, files), pkg = await json(path.join(output, 'package.json'));
    await removeOwned(output, path.join(output, 'node_modules'));
    const delivered = new Map(files.map(file => [file.path, file] as const));
    for (const filename of sourceFiles) {
      const file = delivered.get(filename);
      if (!file || file.kind) throw new Error('Tracked source was omitted from the release: ' + filename);
      const original = await fileIdentity(path.join(root, filename));
      if (original.bytes !== file.bytes || original.sha256 !== file.sha256) throw new Error('Candidate changed while packaging: ' + file.path);
    }
    for (const dependency of dependencies.packages) {
      const referenced = [
        ...dependency.licenses,
        ...dependency.licenseTexts,
        ...(dependency.licenseSources ?? []).flatMap((source) => [
          ...source.licenseTexts,
          ...('notices' in source && Array.isArray(source.notices) ? source.notices : []),
        ]),
      ];
      for (const reference of referenced) {
        const entry = delivered.get(reference);
        if (!entry || entry.kind) throw new Error(`Dependency license reference is absent from the release: ${dependency.name} -> ${reference}`);
      }
    }
    const sharpOfferPath = sources.offers.find((offer) => /^tools\/release\/source-materials\/sharp-[^/]+\/catalog\.json$/u.test(offer));
    if (sharpOfferPath) {
      const sharpCatalog: {
        platforms: Array<{ platform: string; arch: string; component: { name: string; version: string } }>;
        recipes: Array<{ path: string }>;
      } = await json(path.join(output, sharpOfferPath));
      const platformEntry = sharpCatalog.platforms.find((entry) => entry.platform === process.platform && entry.arch === process.arch);
      const noticeRecipe = sharpCatalog.recipes.find((recipe) => recipe.path.endsWith('/THIRD-PARTY-NOTICES.md'));
      if (!platformEntry || !noticeRecipe) throw new Error('Current Sharp release platform or notice recipe is absent.');
      const expectedNotice = path.posix.join('tools/release/source-materials', noticeRecipe.path);
      const sharpDep = dependencies.packages.find((entry) => entry.name === platformEntry.component.name && entry.version === platformEntry.component.version);
      const hasNoticeSource = sharpDep?.licenseSources?.some((source) => 'notices' in source && Array.isArray(source.notices) && source.notices.includes(expectedNotice));
      if (!sharpDep || !sharpDep.licenses.includes(expectedNotice) || !hasNoticeSource) {
        throw new Error(`Current Sharp platform dependency is missing its third-party notice reference: ${platformEntry.component.name}`);
      }
    }
    if ((await gitCommand(['rev-parse', 'HEAD'], { cwd: root })).trim() !== commit
      || !await cleanCandidate(root, generated, output)) throw new Error('Candidate changed while packaging.');
    const manifest = {
      candidate: { commit, tree: gitTree }, webClient, package: { name: pkg.name, version: pkg.version, license: pkg.license },
      builtWith: { node: process.version, npm: npmVersion, platform: process.platform, architecture: process.arch,
        libc: (process.report.getReport() as { header: { glibcVersionRuntime?: string } }).header.glibcVersionRuntime ?? null },
      installation: { command: 'node tools/release/prepare.ts', productionOnly: true, lifecycleScripts: false,
        generatedNpmFilesExcluded: ['node_modules/.bin/**', 'node_modules/.package-lock.json'] },
      prerequisites: { node: pkg.engines.node, npm: 'npm bundled with Node.js; the supplied cache is verified with builtWith.npm',
        postgres: 'A PostgreSQL database with permission to create schemas. Supply its URL privately through MEDIAMANAGER_POSTGRES.',
        mediaTools: 'External valid FFmpeg 4.4 or later and matching ffprobe; neither executable is bundled.',
        startup: 'Run npm start and open the server address in a browser. MEDIAMANAGER_DATA_DIR selects persistent application data for first use. Explicit target and instance settings retain strict selection.' },
      sourceOffers: sources.offers, knownMaterialLimitations: sources.limitations,
      unresolvedDeclaredDependencyLicenseTexts: dependencies.unavailableLicenseTexts,
      dependencies: dependencies.packages, installedFiles, files,
    };
    await writeJson(path.join(output, 'release.json'), manifest);
    await writeJson(output + '.receipt.json', { candidate: manifest.candidate, builtWith: manifest.builtWith,
      manifest: { path: 'release.json', ...await fileIdentity(path.join(output, 'release.json')) } });
    published = true;
    return manifest;
  } catch (error) { failed = true; primary = error; throw error; }
  finally {
    const cleanupErrors = [];
    try { await removeOwned(temporaryParent, work); } catch (error) { cleanupErrors.push(error); }
    if (!published) {
      try { await removeOwned(temporaryParent, output); } catch (error) { cleanupErrors.push(error); }
    }
    if (cleanupErrors.length) {
      if (failed) throw new AggregateError([primary, ...cleanupErrors], (primary as { message: undefined | string })?.message ?? 'Release packaging and cleanup failed.', { cause: primary });
      throw cleanupErrors.length === 1 ? cleanupErrors[0] : new AggregateError(cleanupErrors, 'Release cleanup failed.');
    }
  }
}

if (isCliEntry(import.meta)) {
  if (process.env.GITHUB_ACTIONS !== 'true') throw new Error('Build release packages in GitHub Actions.');
  if (process.argv.length !== 3) throw new Error('Usage: node tools/release/package.ts NEW_OUTPUT_UNDER_TEST_OUTPUT');
  const root = fileURLToPath(new URL('../../', import.meta.url));
  await packageRelease(root, process.argv[2]);
}
