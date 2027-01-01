import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, mkdtemp, rm, statfs, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { readServerIdentity } from '../../src/core/server-identity.js';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { clrTrim } from '../../src/metadata/whitespace.js';
import { equalsIgnoreCase } from '../../src/users/native.js';
import { localFolders, mediaFoldersUnchanged } from '../../src/migration/library-storage-plan.js';
import { reviewedLibraries } from '../../src/migration/mounted-asset.js';
import { exchangeMetadataRoot, metadataDirectory } from '../../src/migration/emby/assets.js';
import { inspectExchangeInput, inspectMetadata } from '../../src/migration/metadata-inventory.js';
import { metadataVolumeIdentity, metadataVolumeMarker } from '../../src/migration/metadata-volume.js';
import { directory, exists, fileHash, inside, readEmbyExportManifest, readEmbyImportManifest } from '../../src/migration/emby/files.js';
import { artworkIdentity, assertStoppedEmby, nativeFingerprint } from '../../src/migration/emby/handoff.js';
import { readExplicitPostgresSchema, readExplicitPostgresUrl } from './cli-common.ts';
import { runEmby } from './emby.ts';
import { restorePreferences, reviewPreferences } from './handoff-preferences.ts';
import { handoffDigest, postgresFootprint, previousHandoff, previousJellyfinHandoff, rememberedEmbySource,
  rememberInstallations } from './handoff-schema.ts';
import { checkUnusedMetadata, jellyfinInstallations } from './jellyfin-layout.ts';
import { describeInstallation, inspectInstallation, InstallationFiles } from './installation-storage.ts';
import { accountForCatalogs } from './retained-catalogs.ts';
import { migrateInstance } from './migrate-instance.ts';
import { planStorage } from './plan-storage.ts';
import { inspectInstanceConfiguration } from '../../src/configuration.js';
import { prepareInstance } from './prepare-instance.ts';
import { connectInstanceReceiver, connectReceiver, ReceiverError } from './ssh-receiver.ts';

export type MigrationOptions = Record<string, string | undefined>;
export type Input = Record<string, unknown>;
export type Job = { state: 'running' | 'done' | 'failed'; receipt?: object; problem?: string };

const record = (input: unknown): input is Input => !!input && typeof input === 'object' && !Array.isArray(input);
export class ReviewError extends Error {}
function reject(reason: string): never { throw new ReviewError(reason); }
const field = (value: unknown) => typeof value === 'string' && !/[\u0000-\u001f\u007f]/u.test(value) ? value : '';
const pgVariable = 'MEDIAMANAGER_POSTGRES';

// Keep the physical workspace private. A mounted directory can become an
// ordinary, writable directory at exactly the same path after a disconnect.
export async function inspectWorkspace(root: string, required = 0n) {
  const resolved = await directory(root).catch(() => reject('mounts'));
  const state = await lstat(resolved, { bigint: true });
  await access(resolved, constants.W_OK | constants.X_OK).catch(() => reject('mounts'));
  const volume = await statfs(resolved, { bigint: true });
  const available = volume.bavail * volume.bsize;
  if (available <= required) reject('space');
  const workspaceId = createHash('sha256').update([resolved, state.dev, state.ino].join('/')).digest('hex');
  return { workspaceId, availableBytes: String(available) };
}
async function embyInstallations(environment: NodeJS.ProcessEnv) {
  const options = process.platform === 'win32' ?
    [environment.APPDATA && path.join(environment.APPDATA, 'Emby-Server/programdata'),
      environment.ProgramData && path.join(environment.ProgramData, 'Emby-Server/programdata')] :
    ['/var/lib/emby', '/config', path.join(homedir(), '.config/emby-server')];
  const found: string[] = [];
  for (const root of options) {
    if (!root || !path.isAbsolute(root) || root.startsWith('\\\\') || root.startsWith('//')) continue;
    if (!await exists(path.join(root, 'data/library.db')) || !await exists(path.join(root, 'data/users.db'))) continue;
    const resolved = await directory(root);
    if (!found.some(value => !path.relative(value, resolved))) found.push(resolved);
  }
  return found;
}

// Only inspect server-defined locations. Selection of a discovered folder
// is checked again on review and after shutdown, without opening a live DB.
export async function installationChoices(args: MigrationOptions, direction: unknown, env: NodeJS.ProcessEnv) {
  if (direction === 'to-emby' && !args['--template']) {
    const instance = args['--instance'], workspace = args['--workspace'];
    const schema = env.MEDIAMANAGER_POSTGRES_SCHEMA, connection = env.MEDIAMANAGER_POSTGRES;
    if (instance && workspace && schema && connection && (await readEmbyImportManifest(instance))?.handoff?.kind === 'emby') {
      const source = await rememberedEmbySource(connection, schema, instance, workspace).catch(() => undefined);
      if (source) return [source];
    }
    return embyInstallations(env);
  }
  if (direction !== 'from-emby' && direction !== 'from-jellyfin') return [];
  const emby = direction === 'from-emby';
  const configured = args[emby ? '--emby' : '--jellyfin'];
  if (configured && configured !== 'auto') return [await directory(configured)];
  return emby ? embyInstallations(env) : jellyfinInstallations(env);
}

function generation(plan: object) {
  // Allocation can fluctuate during review. Keep the actual creation
  // receipts, catalog, mount and source generations in the comparison.
  return JSON.stringify(plan, (name, value) =>
    ['availableBytes', 'retainedPostgresBytes', 'earlierPostgres', 'setupPostgres'].includes(name) ? undefined : value);
}
async function identity(filename: string, catalog?: InstallationFiles) {
  const state = await lstat(filename, { bigint: true });
  if (!state.isFile()) reject('source');
  catalog?.record('catalog', state);
  return [state.dev, state.ino, state.mtimeNs, state.ctimeNs, state.size].join('/');
}
type Accounts = { id: string; name: string; administrator?: boolean; canKeepPassword?: true }[];

// An intentionally empty library on the same physical path does not need
// a remap. Require separate consent before draining the writer. A missing
// mount, changed path, filesystem root or unverified directory never qualifies.
function reviewReturnStorage(storage: Awaited<ReturnType<typeof planStorage>>) {
  for (const row of storage.folders) {
    if (row.status !== 'empty' || row.original !== 'empty' || !row.directoryId ||
      row.root !== row.identityRoot || row.root === path.parse(row.root).root) continue;
    row.ready = true;
    row.returnAction = row.rcloneMount ? 'keep-rclone-mounted' : 'verify-original-path';
  }
  storage.ready = !storage.unsupported && storage.folders.every(folder => folder.ready);
}

function ownerChoices(accounts: Accounts) {
  const active = accounts.filter(account => account.administrator);
  return active.length ? active : accounts.filter(account => account.administrator === undefined);
}

// Never turn a remotely supplied network share into a login attempt.
// The operator may explicitly approve such roots in a host-side paths file.
function mappings(input: Input) {
  if (!input.paths) return new Map<string, string>();
  const pairs = localFolders(input.paths);
  for (const root of pairs.values()) {
    if (root.startsWith('\\\\') || root === path.parse(root).root || /[\0\r\n]/u.test(root)) reject('source');
  }
  return pairs;
}

export async function planMigration(args: MigrationOptions, input: Input, env: NodeJS.ProcessEnv) {
  const direction = field(input.direction);
  if (!['create', 'from-jellyfin', 'to-jellyfin', 'from-emby', 'to-emby'].includes(direction)) reject('request');
  const inbound = direction.startsWith('from-'), emby = direction.endsWith('emby'), fresh = direction === 'create';
  if (inbound && input.stopped !== true) reject('stopped');
  if (!inbound && (input.source !== undefined || !emby && input.installation !== undefined)) reject('source');
  if (direction !== 'to-emby' && input.templateFolder !== undefined) reject('template');
  const workspace = await directory(args['--workspace'] ?? homedir());
  if (input.metadataFolder !== undefined && (!inbound || args['--metadata-root'])) reject('artwork');
  if (input.receiver === true || input.receiver === 'instance') {
    const wholeInstance = input.receiver === 'instance';
    const alias = args[wholeInstance ? '--ssh-instance-receiver' : '--ssh-receiver'], instance = args['--instance'];
    const schema = readExplicitPostgresSchema({ '--schema': field(input.schema) });
    if (direction !== 'to-jellyfin' || !alias || !instance || input.source || input.reuse || input.compact ||
      schema !== env.MEDIAMANAGER_POSTGRES_SCHEMA) throw new ReceiverError();
    const source = await directory(instance);
    const serverId = await readServerIdentity(path.join(source, 'data/data'));
    const storage = await planStorage(['--instance', source, '--schema', schema, '--postgres-url-env', pgVariable], env,
      undefined, { returningToJellyfin: true });
    const remote = wholeInstance
      ? await connectInstanceReceiver(alias, serverId, source, env.MEDIAMANAGER_MIGRATION_SSH_CONFIG)
      : undefined;
    const receiver = remote ?? await connectReceiver(alias, serverId, env.MEDIAMANAGER_MIGRATION_SSH_CONFIG);
    const files = [await identity(path.join(source, 'data/data/device.txt')), receiver.destination];
    if (remote) {
      files.push(remote.partial ?? '', await identity(path.join(source, 'config/system.xml')),
        await identity(path.join(source, 'config/network.xml')));
    }
    return { direction, source, schema, serverId, output: receiver.output, availableBytes: receiver.availableBytes,
      workspaceId: undefined, artworkId: undefined, preservation: undefined,
      pendingLogins: storage.pendingLogins, wholeInstance, resuming: !!remote?.partial,
      receiver: alias, storage, metadata: undefined, template: undefined, metadataMode: wholeInstance ? 'copy' : '', databaseMode: 'stream',
      embyAccounts: [] as Accounts, managerAccounts: [] as Accounts, command: [] as string[], files };
  }
  const name = field(input.name);
  if (!/^[\p{Letter}\p{Number}](?:[\p{Letter}\p{Number} _-]{0,62}[\p{Letter}\p{Number}_-])?$/u.test(name)
    || /^(?:nul|aux|con|prn|com\d|lpt\d)$/iu.test(name)) reject('name');
  const output = path.join(workspace, name);
  if (await exists(output)) reject('exists');
  async function checkStorageOutput(folders: readonly unknown[]) {
    if (inbound && folders.length && await exists(output + '.storage.json')) reject('exists');
  }
  const schema = readExplicitPostgresSchema({ '--schema': field(input.schema) });
  const connection = readExplicitPostgresUrl({ '--postgres-url-env': pgVariable }, env);
  const setup = inbound && input.managedSetup === true ? env.MEDIAMANAGER_POSTGRES_SCHEMA : undefined;
  if (!inbound && !fresh && env.MEDIAMANAGER_POSTGRES_SCHEMA && schema !== env.MEDIAMANAGER_POSTGRES_SCHEMA)
    reject('schema');
  const pg = ['--schema', schema, '--postgres-url-env', pgVariable];
  const flags = (keys: string[]) => keys.flatMap(k => args[k] ? [k, args[k]] : []);
  const base = { direction, output, schema, ...await inspectWorkspace(workspace) };
  const manifest: { embyAccounts: Accounts; managerAccounts: Accounts } = { embyAccounts: [], managerAccounts: [] };
  if (fresh) {
    const port = field(input.port) || '8096';
    if (!/^[1-9]\d{0,4}$/u.test(port) || Number(port) > 65535) reject('port');
    return { ...base, ...manifest, port, source: '', serverId: '', storage: undefined, template: undefined, artworkId: undefined,
      preservation: await inspectInstallation({ destination: output }),
      metadata: undefined, metadataMode: '', databaseMode: '', files: [], command: ['--new', output, '--port', port, ...pg] };
  }
  const override = field(input.source);
  if (input.source !== undefined && input.source !== override) reject('source');
  let source = inbound ? args[emby ? '--emby' : '--jellyfin'] : args['--instance'] ?? env.MEDIAMANAGER_INSTANCE;
  const discovered = inbound && !override && (!source || source === 'auto');
  if (inbound && input.installation !== undefined) {
    if (override || typeof input.installation !== 'string' ||
      !(await installationChoices(args, direction, env)).includes(input.installation)) reject('source');
    source = input.installation;
  } else if (override) {
    const candidate = path.resolve(workspace, override);
    if (!inside(workspace, candidate) || candidate === workspace) reject('source');
    source = await directory(candidate);
  }
  if ((!source || source === 'auto') && inbound) {
    const candidates = await installationChoices(args, direction, env);
    if (candidates.length !== 1) reject('source');
    source = candidates[0];
  }
  if (!source) reject('source');
  source = await directory(source);
  if (inside(source, output) || inside(output, source)) reject('overlap');
  // The host override describes an incoming installation only. A return must
  // always use the running instance's current metadata, even on the same host.
  let artwork = inbound ? args['--metadata-root'] : undefined;
  if (input.metadataFolder !== undefined) {
    const value = field(input.metadataFolder);
    if (!value || path.isAbsolute(value) || value.includes(':') ||
      value.split(/[\\/]/u).some(part => !part || part.startsWith('.'))) reject('artwork');
    const candidate = path.resolve(workspace, value);
    if (!inside(workspace, candidate) || candidate === workspace) reject('artwork');
    artwork = await directory(candidate).catch(() => reject('artwork'));
    const live = args['--instance'];
    if (inside(artwork, source) || inside(source, artwork) || live && (inside(artwork, live) || inside(live, artwork)))
      reject('overlap');
  }
  const artworkFlags = artwork ? ['--metadata-root', artwork] : [];
  const storageFlags = flags(['--paths', '--rclone-mounts']);
  const usage = new InstallationFiles();
  async function retained(previous: string | undefined, catalog?: string) {
    const footprint = await postgresFootprint(connection, previous, setup);
    const history = footprint.retainedInstallations;
    const receipts = await accountForCatalogs(workspace, usage, history?.native ?? [], catalog
      ? { kind: emby ? 'emby' : 'jellyfin', root: catalog, importing: inbound } : undefined);
    if (inbound && receipts.length) footprint.retainedInstallations = {
      catalogs: history?.catalogs ?? [], setups: history?.setups ?? [], native: receipts,
    };
    return footprint;
  }
  if (!emby) {
    const metadata = input.reuse === true ? 'reuse' : 'copy';
    const detected = discovered ? [['--config', env.JELLYFIN_CONFIG_DIR], ['--cache', env.JELLYFIN_CACHE_DIR],
      ['--log', env.JELLYFIN_LOG_DIR]].flatMap(([key, value]) => key && value && !args[key] ? [key, value] : []) : [];
    const command = [...(inbound ? ['--jellyfin', source, '--mode', input.compact === true ? 'compact' : 'copy',
      ...detected, ...artworkFlags, ...flags(['--config', '--cache', '--log', '--mount-contract'])] : ['--return', source]),
      ...pg, '--metadata', metadata, ...storageFlags, '--output', output];
    const review = await migrateInstance(command, env, mappings(input));
    if (review.insufficientSpace) reject('space');
    if (!inbound && metadata === 'reuse') reviewReturnStorage(review.storage);
    await checkStorageOutput(review.storage.folders);
    const files = [await identity(path.join(review.paths.config, 'system.xml')),
      await identity(path.join(review.paths.config, 'network.xml'))];
    if (inbound) files.push(await identity(path.join(review.paths.data, 'data/jellyfin.db'), usage));
    const metadataOutput = metadata === 'reuse' ? review.paths.metadata : path.join(output, 'instance/data/metadata');
    const { revision, ...size } = await inspectMetadata(review.paths.metadata ?? path.join(review.paths.data, 'metadata'),
      !review.paths.metadata, (kind, state) => usage.record(kind, state)).catch(() => reject('artwork'));
    files.push(revision);
    const artworkId = metadata === 'reuse' ? await metadataVolumeIdentity(metadataOutput!) : undefined;
    // A native installation has no previous handoff without the volume marker.
    const previous = !artworkId ? undefined : !inbound ? schema
      : await exists(path.join(review.paths.config, metadataVolumeMarker))
        ? await previousJellyfinHandoff(connection, review.serverId, review.paths.data, artworkId)
        : undefined;
    const catalog = inbound ? path.join(review.paths.data, 'data') : undefined;
    const footprint = artworkId ? await retained(previous, catalog) : undefined;
    const preferences = setup && artworkId ? await reviewPreferences(connection, setup, previous, review.serverId,
      'to-jellyfin', review.paths.data, artworkId) : undefined;
    return { ...review, ...base, ...manifest, source: inbound ? review.paths.data : source, template: undefined, files,
      preservation: await inspectInstallation({ source: review.paths.data, configuration: review.paths.config,
        catalog, metadata: review.paths.metadata, destination: output }, usage),
      artworkId, metadataOutput, ...size, ...footprint, preferences,
      metadata: review.paths.metadata, command: [...command, '--expect-server-id', review.serverId, '--stopped', 'confirmed'] };
  }
  const lineage = inbound ? await readEmbyExportManifest(source) : await readEmbyImportManifest(source);
  const reuse = input.reuse === true;
  const returning = !inbound && lineage?.handoff?.kind === 'emby';
  if (lineage && !!lineage.handoff !== reuse || reuse && (!inbound && !returning || args['--asset-roots'])) reject('handoff');
  const digest = inbound && lineage?.handoff?.kind === 'postgres' ? await handoffDigest(source) : undefined;
  const previous = digest ? env.MEDIAMANAGER_MIGRATION_PREVIOUS_SCHEMA ??
    await previousHandoff(readExplicitPostgresUrl({ '--postgres-url-env': pgVariable }, env), digest) : undefined;
  if (inbound && lineage?.handoff && (!previous || previous === schema ||
      previous === env.MEDIAMANAGER_POSTGRES_SCHEMA || readExplicitPostgresSchema({ '--schema': previous }) !== previous)) reject('previous-schema');
  const needsTemplate = !inbound && (!lineage || returning);
  let template = needsTemplate ? args['--template'] ?? (returning && args['--emby'] !== 'auto' ? args['--emby'] : undefined) : undefined;
  if (!inbound && (input.installation !== undefined || input.templateFolder !== undefined) && (!needsTemplate || template))
    reject('template');
  if (needsTemplate) {
    if (input.stopped !== true) reject('stopped');
    if (!template) {
      if (input.templateFolder !== undefined) {
        const folder = field(input.templateFolder);
        if (!folder || input.installation !== undefined) reject('template');
        template = path.resolve(workspace, folder);
        if (!inside(workspace, template) || template === workspace) reject('template');
      } else {
        const choices = await installationChoices(args, direction, env);
        if (typeof input.installation !== 'string' || !choices.includes(input.installation)) reject('template');
        template = input.installation;
      }
    }
    template = await directory(template);
    if (inside(template, source) || inside(source, template) || inside(template, output) || inside(output, template))
      reject('overlap');
  }
  const embyRoot = inbound ? source : returning ? undefined : template;
  if (reuse && embyRoot) await assertStoppedEmby(embyRoot);
  const details = embyRoot ? await runEmby('inspect', ['--source', embyRoot, '--accounts', 'list',
    ...template ? ['--compare-instance', source, ...pg] : []], env) : undefined;
  const restoredServerId = inbound ? details?.restoredServerId : undefined;
  if (details) {
    manifest.embyAccounts = restoredServerId ? [] : details.embyAccounts ?? [];
    if (inbound && manifest.embyAccounts.length && !ownerChoices(manifest.embyAccounts).length) reject('no-owner');
    manifest.managerAccounts = details.managerAccounts ?? [];
    if (manifest.managerAccounts.length > manifest.embyAccounts.length) reject('accounts');
  }
  const { metadata, revision, ...size } = await inspectExchangeInput(source, inbound ? 'emby' : 'jellyfin', artwork, !inbound,
    (kind, state) => usage.record(kind, state))
    .catch(() => reject('artwork'));
  if (reuse) {
    const identity = await artworkIdentity(metadata).catch(() => reject('handoff-artwork'));
    if (lineage?.handoff && lineage.handoff.artwork !== identity) reject('changed');
    const live = args['--instance'];
    if (inbound && live && (inside(metadata, live) || inside(live, metadata))) reject('overlap');
  }
  if (input.metadataFolder !== undefined || reuse && inbound) {
    const original = await exchangeMetadataRoot(source, 'emby');
    if (inside(source, original) && original !== metadata && await exists(original)) await checkUnusedMetadata(original);
  }
  if (inside(metadata, output) || inside(output, metadata)) reject('overlap');
  const storage = await planStorage([...(inbound ? ['--emby', source] : ['--instance', source, ...pg]), ...storageFlags], env, mappings(input));
  if (!inbound && reuse) reviewReturnStorage(storage);
  await checkStorageOutput(storage.folders);
  for (const folder of storage.folders) {
    if ((folder.status === 'readable' || folder.status === 'empty') &&
      [source, metadata, output, ...template ? [template] : []].some(root => inside(folder.root, root) || inside(root, folder.root)))
      reject('overlap');
  }
  const files = [revision];
  let retainedEmbyBytes: string | undefined;
  const templateMetadata = returning ? metadata : args['--template-metadata-root'];
  let templateArtwork: string | undefined;
  if (template) {
    if (returning && await nativeFingerprint(template, metadata) !== lineage?.handoff?.catalog) reject('original-catalog');
    const capture = await inspectExchangeInput(template, 'emby', templateMetadata, false, (kind, state, root) => {
      if (kind === 'metadata' && root === metadata) return;
      usage.record(kind === 'metadata' ? 'templateMetadata' : kind === 'catalog' ? 'templateCatalog' : 'templateJournal', state);
    })
      .catch(() => reject('artwork'));
    if (inside(capture.metadata, output) || inside(output, capture.metadata)) reject('overlap');
    if (capture.metadata !== metadata) templateArtwork = capture.metadata;
    if (returning) retainedEmbyBytes = capture.databaseBytes;
    files.push(capture.revision);
  }
  const serverId = inbound ? String(details!.identity) : await readServerIdentity(path.join(source, 'data/data'));
  const command = ['--source', source, '--output', output, ...pg, ...artworkFlags, ...flags(['--asset-roots']),
    ...reuse ? ['--metadata', 'reuse'] : [], ...previous ? ['--previous-schema', previous] : [],
    ...inbound ? flags(['--mount-contract']) : [], ...template ? ['--template', template,
      ...templateMetadata ? ['--template-metadata-root', templateMetadata] : []] : []];
  const footprint = reuse ? await retained(inbound ? previous : schema,
    inbound ? path.join(source, 'data') : template && path.join(template, 'data')) : undefined;
  const artworkId = reuse ? await metadataVolumeIdentity(metadata) : undefined;
  const preferences = setup && artworkId && restoredServerId ? await reviewPreferences(connection, setup, previous,
    restoredServerId, 'to-emby', path.join(source, 'data'), artworkId) : undefined;
  return { ...base, ...manifest, source, serverId, restoredServerId, template, files, storage, metadata, metadataMode: reuse ? 'reuse' : 'convert',
    preservation: await inspectInstallation({ source: inbound ? source : path.join(source, 'data'),
      configuration: path.join(source, 'config'), catalog: inbound ? path.join(source, 'data') : undefined, metadata,
      template, templateConfiguration: template && path.join(template, 'config'), templateCatalog: template && path.join(template, 'data'),
      templateMetadata: templateArtwork, destination: output }, usage),
    artworkId, preferences,
    ...retainedEmbyBytes && { retainedEmbyBytes },
    ...footprint,
    ...size, ...digest && { handoffDigest: digest }, metadataOutput: reuse ? metadata : metadataDirectory(output, inbound ? 'jellyfin' : 'emby'),
    databaseMode: reuse ? inbound ? 'retained-source' : 'build-at-destination' : 'exchange', counts: details?.counts, command };
}

type Plan = Awaited<ReturnType<typeof planMigration>>;

// Do not take a live server offline for a review that is already stale.
// The cold pass is still authoritative for changes while requests drain.
export async function revalidateMigration(args: MigrationOptions, original: Input, saved: Plan, env: NodeJS.ProcessEnv) {
  const plan = await planMigration(args, original, env);
  if ('receiver' in saved && saved.receiver &&
    (!('receiver' in plan) || plan.output !== saved.output || plan.files[1] !== saved.files[1]))
    reject('receiver-destination');
  if (generation(saved) !== generation(plan)) reject('changed');
  return plan;
}

// The SSH handshake in planMigration checks the destination as part of
// the same review as the sender's identity, configuration and media roots.
export async function verifyLocalDestination(plan: Plan) {
  if (plan.workspaceId === undefined) return;
  const required = 'databaseBytes' in plan && plan.databaseMode === 'independent-copy' && plan.databaseBytes
    ? BigInt(plan.databaseBytes) : 0n;
  const { workspaceId } = await inspectWorkspace(path.dirname(plan.output), required);
  if (workspaceId !== plan.workspaceId) reject('changed');
  if (await exists(plan.output) || plan.direction.startsWith('from-') && plan.storage?.folders.length &&
    await exists(plan.output + '.storage.json')) reject('exists');
  if (plan.artworkId && (!plan.metadata ||
    await metadataVolumeIdentity(plan.metadata).catch(() => undefined) !== plan.artworkId)) reject('mounts');
  // Previously unavailable import volumes are intentionally recoverable on
  // the result page. Never extend consent to a replacement for a known one.
  const known = plan.storage?.folders.filter(folder => folder.directoryId) ?? [];
  if (!await mediaFoldersUnchanged(known).catch(() => false)) reject('mounts');
}

// The preview fixes the order of the source accounts. Validate a whole
// batch before consuming any destinations so a rejected edit is atomic.
export class AccountDraft {
  #sources: readonly string[];
  #remaining: Set<string>;
  #targets: string[] = [];
  #cursor?: string;

  constructor({ managerAccounts, embyAccounts }: Pick<Plan, 'managerAccounts' | 'embyAccounts'>) {
    this.#sources = managerAccounts.map(account => account.id);
    this.#remaining = new Set(embyAccounts.map(account => account.id));
    if (!this.#sources.length || new Set(this.#sources).size !== this.#sources.length ||
      this.#remaining.size !== embyAccounts.length) reject('accounts');
  }

  append({ pairs, cursor }: Input) {
    if (cursor !== this.#cursor) reject('changed');
    if (!Array.isArray(pairs) || !pairs.length || pairs.length > 512 ||
      pairs.length + this.#targets.length > this.#sources.length) reject('request');
    const additions = new Set<string>();
    for (const pair of pairs) {
      if (!Array.isArray(pair) || pair.length !== 2 ||
        pair[0] !== this.#sources[this.#targets.length + additions.size] ||
        typeof pair[1] !== 'string' || additions.has(pair[1]) || !this.#remaining.has(pair[1])) reject('accounts');
      additions.add(pair[1]);
    }
    for (const target of additions) {
      this.#remaining.delete(target);
      this.#targets.push(target);
    }
    this.#cursor = randomUUID();
    return { cursor: this.#cursor, accepted: this.#targets.length };
  }

  complete(cursor: unknown) {
    if (!this.#cursor || cursor !== this.#cursor) reject('changed');
    if (this.#targets.length !== this.#sources.length) reject('accounts');
    return Object.fromEntries(this.#sources.map((source, i) => [source, this.#targets[i]!]));
  }
}

// Reject an incomplete submission before taking a live server offline.
// Check the same choices again against the cold inventory before writing.
export function reviewAccounts(plan: Plan, input: Input, keepOwner: boolean) {
  const { direction, embyAccounts, managerAccounts } = plan;
  if ('restoredServerId' in plan && plan.restoredServerId &&
    (input.owner !== undefined || input.password !== undefined || input.repeat !== undefined || keepOwner || input.useEmbyLogin))
    reject('changed');
  if (direction === 'from-emby' && embyAccounts.length) {
    const owner = ownerChoices(embyAccounts).find(a => a.id === input.owner);
    if (!owner || embyAccounts.some(a => a !== owner && equalsIgnoreCase(a.name, owner.name))) reject('owner');
    if (keepOwner || input.useEmbyLogin === true) {
      if (!owner.administrator || input.password !== undefined || input.repeat !== undefined ||
        input.useEmbyLogin === true && (keepOwner || !owner.canKeepPassword)) reject('owner');
      return { owner: owner.name };
    }
    const secret = field(input.password);
    if (!secret.isWellFormed() || !clrTrim(secret) || secret !== input.repeat) reject('password');
    return { owner: owner.name, secret };
  }
  if (plan.template && plan.metadataMode !== 'reuse') {
    const users: Record<string, string> = {};
    const remaining = new Set(embyAccounts.map(a => a.id));
    for (const account of managerAccounts) {
      const selected = record(input.users) && input.users[account.id];
      if (typeof selected !== 'string' || !remaining.delete(selected)) reject('accounts');
      users[account.id] = selected;
    }
    return { users };
  }
  return {};
}

export function describePlan({ command: _command, files: _files, workspaceId: _workspace, artworkId: _artwork,
  preservation, ...publicPlan }: Plan, setup = false) {
  if ('handoffDigest' in publicPlan) delete publicPlan.handoffDigest;
  if ('retainedInstallations' in publicPlan) delete publicPlan.retainedInstallations;
  if ('preferences' in publicPlan) delete publicPlan.preferences;
  const storage = publicPlan.storage;
  // Only count additional full copies of the reviewed catalogs and artwork.
  // Reflinks may save space, while conversion, private files and PostgreSQL
  // may need much more. This is advisory and never a peak-space guarantee.
  let copies: { estimatedCopyBytes: string; copySpaceWarning: boolean } | undefined;
  if ('metadataBytes' in publicPlan && typeof publicPlan.metadataBytes === 'string' &&
    typeof publicPlan.databaseBytes === 'string' && publicPlan.direction.startsWith('from-')) {
    const database = ['reserved-source', 'retained-source'].includes(publicPlan.databaseMode) ? 0n : BigInt(publicPlan.databaseBytes);
    const artwork = BigInt(publicPlan.metadataBytes);
    const total = database + artwork * (publicPlan.metadataMode === 'reuse' ? 0n : publicPlan.metadataMode === 'convert' ? 2n : 1n);
    copies = { estimatedCopyBytes: total.toString(), copySpaceWarning: total > 0n && total >= BigInt(publicPlan.availableBytes) };
  }
  return { ...publicPlan, ...copies, ...preservation && { preservation: describeInstallation(preservation, setup) },
    ...publicPlan.direction === 'from-emby' && { embyAccounts: ownerChoices(publicPlan.embyAccounts) },
    storage: storage && { folders: storage.folders.map(({ directoryId: _private, ...folder }) => folder), ready: storage.ready,
    unsupported: storage.unsupported } };
}

export async function reviewFolders(args: MigrationOptions, source: Input, saved: Plan, raw: unknown, env: NodeJS.ProcessEnv) {
  const rows = saved.storage?.folders;
  if (!rows || !Array.isArray(raw) || !saved.direction.startsWith('from-') || raw.length !== rows.length) reject('request');
  // Only an inbound plan with a reviewed installation may remap media.
  // Never authorize a missing inventory by comparing two absent values.
  if (!saved.preservation) reject('changed');
  const changed: [string, string][] = [];
  for (const [index, row] of rows.entries()) {
    const value = field(raw[index]);
    if (value !== raw[index]) reject('source');
    if (!value || value === row.root && (row.status !== 'empty' || row.ready)) continue;
    changed.push([row.identityRoot, value]);
  }
  const input = { ...source, paths: Object.fromEntries([...mappings(source), ...changed]) };
  const plan = await planMigration(args, input, env);
  if (!plan.preservation || plan.serverId !== saved.serverId || plan.source !== saved.source || plan.workspaceId !== saved.workspaceId ||
    plan.artworkId !== saved.artworkId || generation(plan.preservation) !== generation(saved.preservation) ||
    generation(plan.files) !== generation(saved.files))
    reject('changed');
  return { input, plan };
}

export function reviewEmptyFolders(plan: Plan, input: Input) {
  const handoff = plan.direction.startsWith('to-') && plan.metadataMode === 'reuse';
  if (handoff && !plan.storage?.ready) reject('mounts');
  if ((plan.direction.startsWith('from-') || handoff) && input.allowEmpty !== true &&
    plan.storage?.folders.some(folder => folder.status === 'empty' && folder.ready)) reject('confirm');
}

type StorageFolder = Pick<Awaited<ReturnType<typeof planStorage>>['folders'][number],
  'identityRoot' | 'root' | 'rcloneMount' | 'status' | 'ready' | 'directoryId'>;
type StoragePlan = { output: string; schema: string; storage?: { ready: boolean; folders: StorageFolder[] } };
export type StorageCheck = { plan: StoragePlan; paths: Record<string, string>; generationId: string };
type Guard = () => Promise<unknown>;

// Return indexes into the approved list. Newly discovered paths and
// physical directory IDs must never be disclosed by a recheck.
function mediaIssues(expected: StorageFolder[], observed: StorageFolder[], retry: boolean) {
  const current = new Map(observed.map(folder => [folder.identityRoot, folder]));
  return expected.flatMap((before, index) => {
    const folder = current.get(before.identityRoot);
    if (!folder || before.root !== folder.root || (before.ready || before.rcloneMount) && before.rcloneMount !== folder.rcloneMount)
      return [{ index, status: 'changed' }];
    if (!folder.ready) return [{ index, status: folder.status === 'readable' ? 'changed' : folder.status }];
    if (folder.status === 'empty' && (before.status !== 'empty' || !before.ready)) return [{ index, status: 'empty' }];
    if (!folder.directoryId || !['readable', 'empty'].includes(folder.status) ||
      before.ready && (before.directoryId !== folder.directoryId || !retry && before.status !== folder.status))
      return [{ index, status: 'changed' }];
    return [];
  });
}

// Check the newly imported database against the exact folders approved in
// the review. Rechecking an unavailable mount cannot authorize a different
// directory at any of the paths that were already approved.
async function publishStorage(args: MigrationOptions, original: Input, plan: StoragePlan, output: string,
  env: NodeJS.ProcessEnv, mode: 'publish' | 'retry' | 'inspect') {
  const expected = plan.storage?.folders ?? [];
  const storage = await planStorage(['--instance', output, '--schema', plan.schema, '--postgres-url-env', pgVariable,
    ...['--paths', '--rclone-mounts'].flatMap(k => args[k] ? [k, args[k]] : []),
    '--output', plan.output + '.storage.json'], env, mappings(original), {
    accept: folders => mode !== 'inspect' && folders.length === expected.length &&
      !mediaIssues(expected, folders, mode === 'retry').length,
  });
  if (storage.unsupported || storage.folders.length !== expected.length) reject('changed');
  return { storage: storage.output, folders: storage.folders, issues: mediaIssues(expected, storage.folders, mode === 'retry') };
}

export async function storageRecovery(args: MigrationOptions, original: Input, plan: Plan, output: string, env: NodeJS.ProcessEnv,
  guard?: Guard) {
  if (!plan.direction.startsWith('from-') || !plan.storage?.folders.length || plan.storage.unsupported ||
    await exists(plan.output + '.storage.json')) return;
  const folders = plan.storage.folders.map(({ identityRoot, root, rcloneMount, status, ready, directoryId }) =>
    ({ identityRoot, root, rcloneMount, status, ready, directoryId }));
  return storageRetry(args, output, env, { plan: { output: plan.output, schema: plan.schema,
    storage: { ready: plan.storage.ready, folders } }, paths: Object.fromEntries(mappings(original)) }, guard);
}

// Reopen only the published target. Never consult the old server or regenerate
// a conversion command from a browser request after a process restart.
export async function reopenStorage(args: MigrationOptions, output: string, schema: string | undefined, direction: string,
  env: NodeJS.ProcessEnv, check: StorageCheck, guard: Guard) {
  const bundle = check.plan.output;
  if (!['from-jellyfin', 'from-emby'].includes(direction) || !check.generationId || !check.plan.storage?.folders.length ||
    !schema || schema !== check.plan.schema || path.dirname(bundle) !== await directory(args['--workspace']!) ||
    output !== (direction === 'from-jellyfin' ? path.join(bundle, 'instance') : bundle)) reject('changed');
  return storageRetry(args, output, env, check, guard);
}

async function storageRetry(args: MigrationOptions, output: string, env: NodeJS.ProcessEnv,
  { plan, paths, generationId }: Omit<StorageCheck, 'generationId'> & { generationId?: string }, guard?: Guard) {
  const instanceGeneration = async () => {
    await directory(output);
    const root = await lstat(output, { bigint: true });
    const files = await Promise.all(['data/data/device.txt', 'config/system.xml', 'config/network.xml'].map(async name => {
      const file = path.join(output, name);
      await directory(path.dirname(file));
      return [await identity(file), await fileHash(file)];
    }));
    const { metadataPath } = await inspectInstanceConfiguration(output);
    const { revision } = await inspectMetadata(metadataPath, metadataPath === path.join(output, 'data/metadata'))
      .catch(() => reject('changed'));
    return createHash('sha256').update(JSON.stringify([plan, paths, [root.dev, root.ino].join('/'), files,
      metadataPath, revision, await guard?.()])).digest('hex');
  };
  const saved = generationId ?? await instanceGeneration();
  const verify = async () => {
    if (await instanceGeneration() !== saved || await exists(plan.output + '.storage.json')) reject('changed');
  };
  const check: StorageCheck = { plan, paths, generationId: saved };
  return Object.assign(async (inspect = false) => {
    await verify();
    return publishStorage(args, { paths }, plan, output, env, inspect ? 'inspect' : 'retry');
  }, { check, verify });
}

export async function executeMigration(args: MigrationOptions, original: Input, saved: Plan, input: Input, env: NodeJS.ProcessEnv,
  adminVerifier?: string, startup = false, beforeWrite?: () => Promise<void>) {
  if (input.confirm !== true || input.maintenance !== true || saved.metadataMode === 'reuse' && input.exclusive !== true)
    reject('confirm');
  const plan = await revalidateMigration(args, original, saved, env);
  reviewEmptyFolders(plan, input);
  await beforeWrite?.();
  const { direction, command } = plan;
  const history = 'retainedInstallations' in plan && plan.retainedInstallations;
  const preferences = 'preferences' in plan && plan.preferences;
  const recheck = direction.startsWith('to-') && plan.metadataMode === 'reuse' ? async () => {
    if (!plan.storage || !await mediaFoldersUnchanged(plan.storage.folders)) reject('mounts');
  } : direction.startsWith('from-') && (history || preferences) ? async () => {
    const connection = readExplicitPostgresUrl({ '--postgres-url-env': pgVariable }, env);
    if (history) await rememberInstallations(connection, plan.schema, history);
    if (preferences) await restorePreferences(connection, plan.schema, preferences);
  } : undefined;
  const returnFolders = direction.startsWith('to-') ? plan.storage?.folders
    .filter(folder => folder.returnAction !== 'verify-original-path')
    .map(({ identityRoot, root, status, rcloneMount, returnAction }) => ({ identityRoot, root, status, rcloneMount, returnAction })) : undefined;
  const mounts = returnFolders?.length ? { returnFolders } : {};
  if ('receiver' in plan && plan.receiver) {
    if (plan.wholeInstance ? input.transferInstance !== true : input.transfer !== true) reject('confirm');
    const connectionString = readExplicitPostgresUrl({ '--postgres-url-env': pgVariable }, env);
    const database = await PostgresDatabase.open({ connectionString, schema: plan.schema, deferRuntimeSchemaInitialization: true });
    try {
      if (plan.wholeInstance) {
        const sent = await connectInstanceReceiver(plan.receiver, plan.serverId, plan.source, env.MEDIAMANAGER_MIGRATION_SSH_CONFIG,
          { output: plan.output, destination: plan.files[1], database });
        return { serverId: plan.serverId, receiver: plan.receiver, output: sent.output, streamSha256: sent.streamSha256,
          generation: sent.generation, sent: sent.sent, reused: sent.reused, pendingLogins: sent.pendingLogins,
          verified: true, wholeInstance: true };
      }
      const sent = await connectReceiver(plan.receiver, plan.serverId, env.MEDIAMANAGER_MIGRATION_SSH_CONFIG,
        { output: plan.output, destination: plan.files[1], database });
      return { serverId: plan.serverId, receiver: plan.receiver, output: sent.output, streamSha256: sent.streamSha256,
        pendingLogins: sent.pendingLogins, verified: true, databaseOnly: true, ...mounts };
    } finally { await database.close(); }
  }
  if (direction === 'create') {
    const result = await prepareInstance(command, env);
    return { output: result.instancePath, serverId: result.serverId, schema: result.schema, verified: result.verified };
  }
  let receipt;
  if (direction.endsWith('jellyfin')) {
    const result = await migrateInstance(command, env, mappings(original), recheck);
    if (result.reviewOnly || !result.verified) reject('verify');
    receipt = { output: result.instancePath, serverId: result.serverId, schema: result.schema,
      tables: result.tables.length, verified: result.verified, arguments: result.jellyfinArguments, pendingLogins: result.pendingLogins };
  } else {
    const variables = { ...env };
    let scratch: string | undefined;
    try {
      const { owner, secret, users } = reviewAccounts(plan, input, !!adminVerifier);
      if (owner) command.push('--admin-user', owner);
      if (secret) {
        variables.MM_EXCHANGE_PASSWORD = secret;
        command.push('--admin-password-env', 'MM_EXCHANGE_PASSWORD');
      }
      if (users) {
        scratch = await mkdtemp(path.join(tmpdir(), 'mm-map-'));
        const mapping = path.join(scratch, randomUUID() + '.json');
        await writeFile(mapping, JSON.stringify({ users }), { flag: 'wx', mode: 0o600 });
        command.push('--identity-map', mapping);
      }
      const reviewedAdministrators = owner ? plan.embyAccounts
        .filter(a => a.id === input.owner || a.administrator && a.canKeepPassword)
        .map(({ id, name }) => ({ id, name })) : undefined;
      // Keep the first-run browser on the selected server's HTTP port.
      const initialHttpPort = startup && direction === 'from-emby'
        ? Number((await inspectInstanceConfiguration(args['--instance']!)).networkConfiguration?.InternalHttpPort) : undefined;
      if (initialHttpPort !== undefined && (!Number.isInteger(initialHttpPort) || initialHttpPort < 1 || initialHttpPort > 65535))
        reject('port');
      const mounts = reviewedLibraries(plan.storage?.folders ?? []);
      if ('handoffDigest' in plan && plan.handoffDigest && plan.handoffDigest !== await handoffDigest(plan.source)) reject('changed');
      const result = await runEmby(direction === 'from-emby' ? 'import' : 'export', command, variables,
        { adminVerifier, reviewedAdministrators, initialHttpPort, reviewedInputs: plan.files, afterDatabaseCommit: recheck,
          reviewedLibraries: mounts?.length ? mounts : undefined });
      receipt = { output: result.output, report: result.report, issues: result.issues, conflicts: result.conflicts,
        administratorIds: reviewedAdministrators?.map(a => a.id),
        ...'restoredServerId' in plan && plan.restoredServerId && { restoredServerId: plan.restoredServerId },
        issueCounts: result.issueCounts, loginReviews: result.loginReviews, loginAccountIds: result.loginAccountIds,
        ...result.originOnlyCounts && { originOnlyCounts: result.originOnlyCounts },
        ...direction === 'to-emby' && result.loginNames && { loginNames: result.loginNames },
        playbackNotes: result.playbackNotes,
        verified: !result.conflicts && !result.issues, schema: plan.schema };
    } finally {
      delete variables.MM_EXCHANGE_PASSWORD;
      if (scratch) await rm(scratch, { recursive: true, force: true });
    }
  }
  if (direction.startsWith('from-') && plan.storage?.folders.length) {
    try {
      if (!plan.storage.ready || !await mediaFoldersUnchanged(plan.storage.folders)) return { ...receipt, ready: false };
      const result = await publishStorage(args, original, plan, receipt.output, env, 'publish');
      if (!result.storage) return { ...receipt, ready: false };
      return { ...receipt, storage: result.storage, ready: true };
    } catch { return { ...receipt, ready: false }; }
  }
  return { ...receipt, ...mounts, ready: plan.storage?.ready === true &&
    !plan.storage.folders.some(folder => folder.returnAction === 'restore-original-path') };
}
