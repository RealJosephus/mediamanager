import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileIdentity, inside, json, tree } from '../materials.ts';

interface MaterialPin {
  path: string;
  bytes: number;
  sha256: string;
  url?: string;
}

interface PackageDistribution {
  name: string;
  lockPath: string;
  version: string;
  url: string;
  integrity: string;
}

interface SharpPlatformEntry {
  platform: string;
  arch: string;
  binding: PackageDistribution;
  component: PackageDistribution;
  versions: Record<string, string>;
  receipt: MaterialPin;
}

interface SharpArchiveEntry extends MaterialPin {
  name: string;
  version: string;
  url: string;
}

interface SharpUpstreamBuild {
  repository: string;
  candidate: { commit: string; tree: string };
  jobReceipt: MaterialPin;
}

interface SharpReleaseCatalog {
  sharp: PackageDistribution;
  libvipsCommit: string;
  platforms: SharpPlatformEntry[];
  archives: SharpArchiveEntry[];
  recipes: MaterialPin[];
  upstreamBuilds: SharpUpstreamBuild[];
}

interface PackageLock {
  packages: Record<string, {
    version?: string;
    resolved?: string;
    integrity?: string;
    link?: boolean;
    os?: string[];
    cpu?: string[];
    optionalDependencies?: Record<string, string>;
  }>;
}

interface RecombinationProfile {
  platform: string;
  architecture: string;
  source: string;
  originalBuildRecipe: string;
  originalVersionRecipe: string;
  originalPatch: string;
  originalNotices: string;
  privatePatch: string;
  redBias: number;
  formats: string[];
  mesonOptions: string[];
  systemPackages: string[];
  pkgConfigDependencies: string[];
  scope: string;
}

export interface ArchiveMember {
  path: string;
  kind: 'file' | 'directory';
  bytes: number;
  sha256?: string;
}

const originalVipsBuildRegion = [
  'mkdir ${DEPS}/vips',
  '$CURL https://github.com/libvips/libvips/releases/download/v${VERSION_VIPS}/vips-$(without_prerelease $VERSION_VIPS).tar.xz | tar xJC ${DEPS}/vips --strip-components=1',
  'cd ${DEPS}/vips',
  '# Use version number in SONAME',
  '$CURL https://gist.githubusercontent.com/lovell/313a6901e9db1bf285f2a1f1180499e4/raw/3988223c7dfa4d22745d9392034b0117abef1446/libvips-cpp-soversion.patch | patch -p1',
  '# Link libvips.so statically into libvips-cpp.so',
  `sed -i'.bak' "s/library('vips'/static_&/" libvips/meson.build`,
  `sed -i'.bak' "/version: library_version/{N;d;}" libvips/meson.build`,
  'if [ "$LINUX" = true ]; then',
  '  # Ensure libvips-cpp.so is linked with -z nodelete',
  `  sed -i'.bak' "/gnu_symbol_visibility: 'hidden',/a link_args: nodelete_link_args," cplusplus/meson.build`,
  '  # Ensure symbols from external libs (except for libglib-2.0.a and libgobject-2.0.a) are not exposed',
  `  EXCLUDE_LIBS=$(find \${TARGET}/lib -maxdepth 1 -name '*.a' ! -name 'libglib-2.0.a' ! -name 'libgobject-2.0.a' -printf "-Wl,--exclude-libs=%f ")`,
  '  EXCLUDE_LIBS=${EXCLUDE_LIBS%?}',
  '  # Localize the g_param_spec_types symbol to avoid collisions with shared libraries',
  '  # See: https://github.com/lovell/sharp/issues/2535#issuecomment-766400693',
  '  printf "{local:g_param_spec_types;};" > vips.map',
  'fi',
  '# Disable building man pages, gettext po files, tools, and (fuzz-)tests',
  `sed -i'.bak' "/subdir('man')/{N;N;N;N;d;}" meson.build`,
  'CFLAGS="${CFLAGS} -O3" CXXFLAGS="${CXXFLAGS} -O3" meson setup _build --default-library=shared --buildtype=release --strip --prefix=${TARGET} ${MESON} \\',
  '  -Ddeprecated=false -Dexamples=false -Dauto_features=enabled -Dintrospection=disabled -Dmodules=disabled -Dcfitsio=disabled -Dfftw=disabled \\',
  '  -Djpeg-xl=disabled ${WITHOUT_HIGHWAY:+-Dhighway=disabled} -Dorc=disabled -Dmagick=disabled -Dmatio=disabled -Dnifti=disabled -Dopenexr=disabled \\',
  '  -Dopenjpeg=disabled -Dopenslide=disabled -Dpdfium=disabled -Dpoppler=disabled -Dquantizr=disabled -Draw=disabled -Dspng=disabled \\',
  '  -Dppm=false -Danalyze=false -Dradiance=false \\',
  '  ${LINUX:+-Dcpp_link_args="$LDFLAGS -Wl,-Bsymbolic-functions -Wl,--version-script=$DEPS/vips/vips.map $EXCLUDE_LIBS"}',
  'meson install -C _build --tag runtime,devel',
].join('\n');

function withoutPrerelease(version: string) {
  return version.replace(/-[A-Za-z0-9]+.*$/u, '');
}

function runTarText(args: readonly string[], cwd: string) {
  return new Promise<string>((resolve, reject) => {
    execFile('tar', args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout, stderr }));
      else resolve(stdout);
    });
  });
}

async function inspectSourceArchiveMembers(archivePath: string, expectedRoot: string): Promise<ArchiveMember[]> {
  const cwd = path.dirname(archivePath);
  const archiveName = path.basename(archivePath);
  const [listingText, verboseText] = await Promise.all([
    runTarText(['-tf', archiveName], cwd),
    runTarText(['-tvf', archiveName], cwd),
  ]);
  const rawNames = listingText.split(/\r?\n/u).filter(Boolean);
  const verboseLines = verboseText.split(/\r?\n/u).filter(Boolean);
  assert.ok(rawNames.length > 0 && rawNames.length === verboseLines.length, 'The complete source membership is invalid.');
  const members: ArchiveMember[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < rawNames.length; i++) {
    const rawPath = rawNames[i]!;
    const verboseLine = verboseLines[i]!;
    // Accept only regular files and directories across both GNU tar and bsdtar listings.
    const match = verboseLine.match(/^([-d])[rwxstST-]{9}[+@.]?\s+(?:(\d+)\s+\S+\s+\S+\s+(\d+)|\S+\/\S+\s+(\d+))\s+/u);
    assert.ok(match && verboseLine.endsWith(' ' + rawPath), 'Unsafe or unsupported original source member.');
    const kind: 'file' | 'directory' = match[1] === 'd' ? 'directory' : 'file';
    const bytes = Number(match[3] ?? match[4]);
    assert.ok(Number.isSafeInteger(bytes) && bytes >= 0, 'Unsafe or unsupported original source member.');
    const cleanPath = rawPath.replace(/\/$/u, '');
    assert.ok(
      !seen.has(cleanPath)
      && !cleanPath.includes('\\')
      && !cleanPath.includes('\0')
      && !cleanPath.includes('\n')
      && !cleanPath.includes('\r')
      && !cleanPath.split('/').some((segment) => ['', '.', '..'].includes(segment))
      && (cleanPath === expectedRoot.slice(0, -1) || cleanPath.startsWith(expectedRoot)),
      'Unsafe or unsupported original source member.',
    );
    seen.add(cleanPath);
    members.push({ path: cleanPath, kind, bytes });
  }
  const files = members.filter((member) => member.kind === 'file');
  const child = spawn('tar', ['-xOf', archiveName], { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let spawnError: Error | undefined;
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-1024 * 1024); });
  child.on('error', (error) => { spawnError = error; });
  const settled = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  let fileIndex = 0;
  let fileBytes = 0;
  let hash = createHash('sha256');
  const finishFile = () => {
    files[fileIndex]!.sha256 = hash.digest('hex');
    fileIndex += 1;
    fileBytes = 0;
    hash = createHash('sha256');
  };
  try {
    for await (const chunk of child.stdout) {
      let offset = 0;
      while (offset < chunk.length) {
        while (fileIndex < files.length && fileBytes === files[fileIndex]!.bytes) finishFile();
        assert.ok(fileIndex < files.length, 'Source archive emitted unbound file bytes.');
        const length = Math.min(chunk.length - offset, files[fileIndex]!.bytes - fileBytes);
        hash.update(chunk.subarray(offset, offset + length));
        fileBytes += length;
        offset += length;
      }
    }
    const { code, signal } = await settled;
    if (spawnError) throw spawnError;
    assert.ok(code === 0 && !signal, `Source archive reader failed (${signal ?? code}): ${stderr}`);
    while (fileIndex < files.length && fileBytes === files[fileIndex]!.bytes) finishFile();
    assert.equal(fileIndex, files.length, 'Source archive regular-file stream is incomplete.');
  } catch (error) {
    child.kill();
    await settled;
    throw error;
  }
  return members;
}

export async function recombinationInputs(root: string) {
  const directory = path.join(root, 'tools/release/source-materials');
  const own = path.join(root, 'tools/release/native-recombination-linux');
  const offer: { sharpRelease: MaterialPin } = await json(path.join(directory, 'source-offer.json'));
  const profile: RecombinationProfile = await json(path.join(own, 'profile.json'));
  const lockPath = path.join(root, 'package-lock.json');
  const lock: PackageLock = await json(lockPath);
  const pins: Array<{ bytes: number; sha256: string; path: string }> = [
    { path: 'package-lock.json', ...await fileIdentity(lockPath) },
  ];
  async function pinned(pin: MaterialPin, base = directory) {
    inside(base, path.join(base, pin.path));
    const actual = await fileIdentity(path.join(base, pin.path));
    assert.deepEqual(actual, { bytes: pin.bytes, sha256: pin.sha256 }, 'A supplied recombination source input changed: ' + pin.path);
    pins.push({ path: path.relative(root, path.join(base, pin.path)).split(path.sep).join('/'), ...actual });
    return readFile(path.join(base, pin.path));
  }
  assert.ok(offer.sharpRelease?.path, 'The current Sharp release source catalog is absent.');
  const catalog: SharpReleaseCatalog = JSON.parse((await pinned(offer.sharpRelease)).toString('utf8'));
  const releaseDirectory = path.posix.dirname(offer.sharpRelease.path);
  const verifyLocked = (distribution: PackageDistribution) => {
    const locked = lock.packages[distribution.lockPath];
    assert.ok(
      distribution.lockPath === 'node_modules/' + distribution.name
      && locked
      && !locked.link
      && locked.version === distribution.version
      && locked.resolved === distribution.url
      && locked.integrity === distribution.integrity,
      'The recombination source differs from the locked distribution: ' + distribution.name,
    );
    return locked;
  };
  const sharpLocked = verifyLocked(catalog.sharp);
  const platformEntry = catalog.platforms.find((value) => value.platform === profile.platform && value.arch === profile.architecture);
  assert.ok(platformEntry, 'The target Sharp release platform is absent from the source catalog.');
  const bindingLocked = verifyLocked(platformEntry.binding);
  const componentLocked = verifyLocked(platformEntry.component);
  assert.ok(
    sharpLocked.optionalDependencies?.[platformEntry.binding.name] === platformEntry.binding.version
    && (platformEntry.binding.name === platformEntry.component.name
      || sharpLocked.optionalDependencies?.[platformEntry.component.name] === platformEntry.component.version)
    && bindingLocked.os?.includes(profile.platform)
    && bindingLocked.cpu?.includes(profile.architecture)
    && componentLocked.os?.includes(profile.platform)
    && componentLocked.cpu?.includes(profile.architecture),
    'The target Sharp component architecture differs from the locked packages.',
  );
  const platformReceipt: Omit<PackageDistribution, 'lockPath'> & { versions: Record<string, string> } = JSON.parse(
    (await pinned(platformEntry.receipt)).toString('utf8'),
  );
  const { lockPath: _componentLockPath, ...expectedComponent } = platformEntry.component;
  assert.deepEqual(
    platformReceipt,
    { ...expectedComponent, versions: platformEntry.versions },
    'The platform component receipt differs from the locked Sharp component.',
  );
  const lockedVersion = platformEntry.versions[profile.source];
  assert.ok(typeof lockedVersion === 'string' && lockedVersion.length > 0, 'The locked libvips version is absent.');
  const archive = catalog.archives.find((value) => value.name === profile.source);
  assert.ok(archive && archive.version === lockedVersion, 'The recombination source differs from the actual supplied version.');
  const releaseVersion = withoutPrerelease(lockedVersion);
  const aggregate = 'libvips-cpp.so.' + releaseVersion;
  const sourceRoot = `${profile.source}-${releaseVersion}/`;
  assert.equal(
    archive.url,
    `https://github.com/libvips/libvips/releases/download/v${lockedVersion}/vips-${releaseVersion}.tar.xz`,
    'The libvips source archive URL differs from the upstream release selection.',
  );

  const findRecipe = (relativePath: string) => {
    const fullPath = path.posix.join(releaseDirectory, relativePath);
    return catalog.recipes.find((value) => value.path === fullPath);
  };
  const buildPin = findRecipe(profile.originalBuildRecipe);
  const versionPin = findRecipe(profile.originalVersionRecipe);
  const originalPatch = findRecipe(profile.originalPatch);
  const noticesPin = findRecipe(profile.originalNotices);
  assert.ok(buildPin && versionPin && originalPatch && noticesPin, 'The original native build inputs are incomplete.');
  const build = (await pinned(buildPin)).toString('utf8');
  const versions = (await pinned(versionPin)).toString('utf8');
  const versionVariable = 'VERSION_' + profile.source.toUpperCase();
  assert.ok(
    versions.split(/\r?\n/u).includes(versionVariable + '=' + lockedVersion),
    'The source version differs from its actual producer selection.',
  );
  assert.ok(
    build.includes('VIPS_CPP_DEP=libvips-cpp.so.$(without_prerelease $VERSION_VIPS)'),
    'The original Linux aggregate SONAME rule changed.',
  );
  assert.ok(build.includes(originalVipsBuildRegion), 'The original libvips build region changed.');
  assert.ok(
    typeof originalPatch.url === 'string' && originalVipsBuildRegion.includes(originalPatch.url),
    'The original SONAME patch URL differs from the build recipe.',
  );
  await pinned(originalPatch);
  await pinned(noticesPin);
  await pinned(archive);
  const upstreamBuild = catalog.upstreamBuilds.find((value) => value.jobReceipt.path.endsWith(`/${profile.platform}-${profile.architecture}.json`));
  assert.ok(upstreamBuild && upstreamBuild.candidate.commit === catalog.libvipsCommit, 'The upstream producer candidate identity is incomplete.');
  const members = await inspectSourceArchiveMembers(path.join(directory, archive.path), sourceRoot);
  const ownInputs = ['profile.json', 'png-red-bias.patch', 'inputs.ts', 'build.ts', 'consumer.ts', 'verify.ts'];
  for (const name of ownInputs) pins.push({ path: 'tools/release/native-recombination-linux/' + name, ...await fileIdentity(path.join(own, name)) });
  return {
    profile: { ...profile, version: lockedVersion, aggregate },
    component: platformEntry.component,
    platform: platformEntry,
    source: {
      name: profile.source,
      version: lockedVersion,
      root: sourceRoot,
      aggregate,
      archive,
      notices: [noticesPin],
    },
    members,
    recipe: {
      candidate: upstreamBuild.candidate,
      build: buildPin,
      versions: versionPin,
      patch: originalPatch,
    },
    pins,
  };
}

export function replaceOnce(text: string, before: string, after: string, description: string) {
  assert.equal(text.split(before).length, 2, 'The original source edit is no longer unique: ' + description);
  return text.replace(before, after);
}

export function originalPatchForExecution(original: Buffer<ArrayBuffer>) {
  const appendLf = original.at(-1) !== 0x0a;
  return {
    bytes: appendLf ? Buffer.concat([original, Buffer.from('\n')]) : Buffer.from(original),
    transformation: appendLf ? 'append-one-terminal-LF' : 'none',
  };
}

export async function pristineSourceSnapshot(
  sourceRoot: string,
  members: Array<{ kind: string; path: string; bytes: unknown; sha256?: unknown }>,
  archiveRoot: string,
) {
  const actual = await tree(sourceRoot);
  const expected = members
    .filter((value) => value.kind === 'file')
    .map((value) => ({ path: value.path.slice(archiveRoot.length), bytes: value.bytes, sha256: value.sha256 }));
  const byPath = (a: { path: string }, b: { path: string }) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  // tree traverses directories before their dotted sibling files; the archive
  // membership is independent of that traversal order. Bind every complete
  // member and its bytes using the same path ordering on both sides.
  assert.deepEqual(actual.toSorted(byPath), expected.toSorted(byPath),
    'Extracted complete libvips files differ from the supplied pristine archive.');
  return actual;
}

export function originalInlineEdits(files: Partial<Record<string, string>>) {
  return {
    'libvips/meson.build': replaceOnce(replaceOnce(files['libvips/meson.build']!, "library('vips'", "static_library('vips'", 'static C aggregate'),
      '    version: library_version,\n    darwin_versions: darwin_versions,\n', '', 'static C version removal'),
    'cplusplus/meson.build': replaceOnce(files['cplusplus/meson.build']!, "    gnu_symbol_visibility: 'hidden',\n",
      "    gnu_symbol_visibility: 'hidden',\n    link_args: nodelete_link_args,\n", 'Linux nodelete'),
    'meson.build': replaceOnce(files['meson.build']!, "subdir('man')\nsubdir('po')\nsubdir('tools')\nsubdir('test')\nsubdir('fuzz')\n", '', 'producer excluded tools and tests'),
  };
}
