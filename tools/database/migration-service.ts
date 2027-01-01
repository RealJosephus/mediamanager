import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { migrationWriteFailure } from './migration-write-failure.ts';
import type { LocalMigrationOwner, MigrationActivation, MigrationControl } from '../../src/http/migration-routes.js';
import { checkImportedLogin, checkImportTarget, planActivation } from './migration-switch.ts';
import { SqliteRecoveryRequired } from './cli-common.ts';
import { MetadataConflict } from './jellyfin-layout.ts';
import { MountedDatabaseError } from './migrate-instance.ts';
import { MissingJellyfinAsset } from '../../src/migration/jellyfin-assets.js';
import { ReceiverError, receiverName } from './ssh-receiver.ts';
import { InstanceTransferError } from './instance-channel.ts';
import { SchemaCompatibilityError } from '../../src/database/sqlite-schema.js';
import type { ProductionEnvironment } from '../../src/production-target.js';
import { directory, exists, inside, readEmbyImportManifest } from '../../src/migration/emby/files.js';
import { ChangedExchangeInput } from '../../src/migration/metadata-inventory.js';
import { BlockedHandoff } from '../../src/migration/emby/exchange.js';
import { EmbyRecoveryRequired } from '../../src/migration/emby/handoff.js';
import { beginHandoff } from '../../src/migration/offline-handoff.js';
import { preferenceStorage, sealPreferences } from './handoff-preferences.ts';
import { rememberEmbySource, rememberHandoff, rememberJellyfinHandoff } from './handoff-schema.ts';
import { AccountDraft, describePlan, executeMigration, installationChoices, planMigration, revalidateMigration, ReviewError, reviewAccounts, reviewEmptyFolders, reviewFolders, storageRecovery, verifyLocalDestination } from './migration-plan.ts';
import type { Input } from './migration-plan.ts';
import { executeRecovery, reviewRecovery, reviewRecoveryFolders, recoveryLocation, recoverySummary, verifyRecoveryAdmission, type RecoveryPlan } from './recover-backup.ts';
import { setupResume, type MigrationResult } from './setup-resume.ts';

type Plan = Awaited<ReturnType<typeof planMigration>>;
type Preview = { id: string; expires: number; owner: string; draft?: { paths: string[]; cursor?: string; bytes: number } };
type Review = Preview & { input: Input; plan: Plan; accounts?: AccountDraft };
type Task = MigrationResult & { owner: string; resumable?: boolean };
const life = 15 * 60_000;
const setupFields = new Map<string, string[]>([
  ['status', ['resume']], ['review', ['name', 'source', 'installation', 'metadataFolder', 'compact', 'reuse', 'stopped']],
  ['folders', ['id', 'paths', 'more', 'cursor']], ['execute', ['id', 'confirm', 'maintenance', 'exclusive', 'allowEmpty']],
  ['recheck', ['id', 'confirm']], ['cancel', ['id']], ['acknowledge', ['id']],
  ['activate', ['id', 'confirm', 'serverId', 'remote']],
]);

// Keep the HTTP body limit for each request. Parts live only on this owner's
// expiring preview and grant no permission to execute it. A new first part
// replaces an interrupted edit. Only the complete list reaches the planner.
function collectFolders(preview: Preview, count: number, input: Input) {
  const { paths, more, cursor } = input;
  if (!Array.isArray(paths) || !paths.length || !paths.every(value => typeof value === 'string') ||
      more !== undefined && more !== true) throw new ReviewError('request');
  const prefix = cursor === undefined ? undefined : preview.draft;
  if (cursor !== undefined && (!prefix || cursor !== prefix.cursor)) throw new ReviewError('changed');
  const length = (prefix?.paths.length ?? 0) + paths.length;
  if (more ? length >= count : length !== count) throw new ReviewError('request');
  const bytes = (prefix?.bytes ?? 0) + Buffer.byteLength(JSON.stringify(paths));
  if (bytes > 4 * 1024 * 1024) throw new ReviewError('request');
  const batch = prefix?.paths ?? [];
  for (const value of paths) batch.push(value);
  if (more) {
    const token = randomUUID();
    preview.draft = { paths: batch, cursor: token, bytes };
    return { body: { id: preview.id, cursor: token, accepted: length } };
  }
  // A failed final validation must not leave the previous cursor usable or
  // restore the pre-edit execute permission. The user can resubmit all paths.
  if (preview.draft) preview.draft = { paths: [], bytes: 0 };
  return batch;
}

// Suggest a destination without creating or reserving it. Review and
// publication still check the chosen path independently.
async function suggestFolder(workspace: string, direction: unknown) {
  const product = direction === 'to-jellyfin' ? 'Jellyfin' : direction === 'to-emby' ? 'Emby'
    : direction === 'create' || direction === 'from-jellyfin' || direction === 'from-emby' ? 'MediaManager' : undefined;
  if (!product) return;
  const root = await directory(workspace);
  if (root === path.parse(root).root || root.startsWith('\\\\')) return;
  for (let i = 1; i <= 33; i++) {
    const name = i === 33 ? product + '-' + randomUUID().slice(0, 8) : product + '-new' + (i === 1 ? '' : '-' + i);
    const output = path.join(root, name);
    if (!await exists(output) && (product !== 'MediaManager' || !await exists(output + '.storage.json'))) return name;
  }
}

const issue = (error: unknown) => error instanceof ReviewError ? error.message
  : error instanceof ChangedExchangeInput ? 'changed'
  : error instanceof InstanceTransferError ? error.problem
  : error instanceof ReceiverError ? 'receiver'
  : error instanceof SqliteRecoveryRequired ? 'recovery'
  : error instanceof EmbyRecoveryRequired ? 'emby-recovery'
  : error instanceof MetadataConflict ? 'metadata'
  : error instanceof MountedDatabaseError ? 'mounted-database'
  : error instanceof MissingJellyfinAsset ? 'jellyfin-asset'
  : error instanceof SchemaCompatibilityError ? 'incompatible' : migrationWriteFailure(error);

/** One operation per server. The lifecycle owner retains this object while
 * the HTTP listener, application services and PostgreSQL pool are drained.
 * Never reopen the source until the cold operation has finished. */
export function createMigrationService(environment: ProductionEnvironment, selector?: string): MigrationControl {
  const env = { ...environment };
  const instance = env.MEDIAMANAGER_INSTANCE;
  const schema = env.MEDIAMANAGER_POSTGRES_SCHEMA;
  if (!instance || !schema || !env.MEDIAMANAGER_POSTGRES) throw new Error('Production selection required.');
  const args = {
    '--workspace': env.MEDIAMANAGER_MIGRATION_WORKSPACE || path.dirname(selector ?? instance),
    '--instance': instance,
    '--jellyfin': env.MEDIAMANAGER_MIGRATION_JELLYFIN,
    '--emby': env.MEDIAMANAGER_MIGRATION_EMBY,
    '--template': env.MEDIAMANAGER_MIGRATION_EMBY_TEMPLATE,
    '--config': env.MEDIAMANAGER_MIGRATION_CONFIG,
    '--log': env.MEDIAMANAGER_MIGRATION_LOG,
    '--cache': env.MEDIAMANAGER_MIGRATION_CACHE,
    '--metadata-root': env.MEDIAMANAGER_MIGRATION_METADATA,
    '--template-metadata-root': env.MEDIAMANAGER_MIGRATION_EMBY_TEMPLATE_METADATA,
    '--rclone-mounts': env.MEDIAMANAGER_MIGRATION_MOUNTS,
    '--paths': env.MEDIAMANAGER_MIGRATION_PATHS,
    '--asset-roots': env.MEDIAMANAGER_MIGRATION_ASSETS,
    '--ssh-receiver': receiverName(env.MEDIAMANAGER_MIGRATION_SSH_RECEIVER),
    '--ssh-instance-receiver': receiverName(env.MEDIAMANAGER_MIGRATION_SSH_INSTANCE_RECEIVER),
  };
  if (!path.isAbsolute(args['--workspace'])) throw new Error('An absolute migration workspace is required.');
  let busy = false, pending: Review | undefined, task: Task | undefined;
  let recovery: (Preview & { plan: RecoveryPlan }) | undefined;
  let queued: (() => Promise<MigrationActivation | void>) | undefined;
  const setups = new Map<string, number>();
  const resume = setupResume(env, selector, args['--workspace']);
  async function remember(active: Task) {
    active.expires = Date.now() + 2 * life;
    if (!active.owner.startsWith('setup:')) return;
    const saved = await resume.save(active).catch(() => false);
    if (!saved && active.resumable) await resume.clear(active.id).catch(() => undefined);
    active.resumable = saved;
  }

  function matchingOwner(plan: Plan, local?: LocalMigrationOwner) {
    if (plan.direction !== 'from-emby' || !local) return;
    const matches = plan.embyAccounts.filter(a => a.name === local.name);
    if (matches.length === 1 && matches[0].administrator) return matches[0].id;
  }
  function reviewed(owner: string, input: Input, plan: Plan, local?: LocalMigrationOwner) {
    if (!input.receiver && (inside(instance!, plan.output) || inside(plan.output, instance!)) ||
      plan.direction.startsWith('from-') && (inside(instance!, plan.source) || inside(plan.source, instance!)))
      throw new ReviewError('overlap');
    const setup = owner.startsWith('setup:');
    if (setup && plan.direction === 'from-emby' && !('restoredServerId' in plan && plan.restoredServerId) &&
      !plan.embyAccounts.some(a => a.administrator && a.canKeepPassword)) throw new ReviewError('original-login');
    pending = { id: randomUUID(), input, plan, owner, expires: Date.now() + life };
    return { body: { id: pending.id, plan: { ...describePlan(plan, setup), ...setup
      ? { embyAccounts: [], managerAccounts: [], originalLogins: true } : { currentOwner: matchingOwner(plan, local) } } } };
  }

  function visibleReceipt(receipt: Awaited<ReturnType<typeof executeMigration>>, startup: boolean) {
    const visible: Record<string, unknown> = { ...receipt };
    delete visible.loginAccountIds;
    delete visible.administratorIds;
    if (startup) delete visible.loginNames;
    return visible;
  }

  async function complete(active: Task, original: Input, plan: Plan, receipt: Awaited<ReturnType<typeof executeMigration>>,
    ownerId?: string) {
    const startup = active.owner.startsWith('setup:');
    const visible = visibleReceipt(receipt, startup);
    active.result = { state: 'done', receipt: visible };
    if (!plan.direction.startsWith('from-')) return;
    if (startup) {
      try { await checkImportedLogin(env, receipt); }
      catch (error) {
        active.result = { state: 'failed', receipt: visible, problem: issue(error) };
        return;
      }
    }
    if ('ready' in receipt && !receipt.ready && plan.storage?.folders.length) {
      const retry = await storageRecovery(args, original, plan, receipt.output, env,
        startup ? () => checkImportTarget(selector, env, receipt) : undefined).catch(() => undefined);
      if (!retry) return;
      visible.mediaReview = plan.storage.folders.map(folder => folder.root);
      resume.bindRetry(active, retry, receipt, ownerId, startup);
      await active.recheck?.verify().catch(() => undefined);
    } else if (selector) {
      active.activation = await planActivation(selector, env, receipt, args['--workspace'], ownerId,
        plan.storage?.folders, startup).catch(() => undefined);
    }
  }

  return {
    async beforeStart() {
      const run = queued;
      queued = undefined;
      if (run) return run();
    },
    async request(owner, input, localOwner, openSetup, session) {
      const problem = (problem: string) => ({ body: { problem } });
      if (busy) return problem('active');
      if (task && task.expires <= Date.now()) task = undefined;
      if (pending && pending.expires <= Date.now()) pending = undefined;
      if (recovery && recovery.expires <= Date.now()) recovery = undefined;
      const setup = owner.startsWith('setup:');
      const restore = input.direction === 'from-backup';
      if (restore && !setup) return problem('request');
      if (setup) {
        // The unclaimed wizard may import only. Never let it choose a
        // database schema, change an account or address an SSH receiver.
        const fields = typeof input.action === 'string' && setupFields.get(input.action);
        if (!fields || input.direction !== 'from-jellyfin' && input.direction !== 'from-emby' && !restore ||
          restore && (input.action === 'review' && Object.keys(input).length !== 2 ||
            input.action === 'recheck') ||
          Object.keys(input).some(key => key !== 'action' && key !== 'direction' && !fields.includes(key)))
          return problem('request');
        for (const [key, until] of setups) if (until <= Date.now()) setups.delete(key);
        if (!setups.has(owner) && task?.owner !== owner && !(openSetup && input.action === 'status')) return problem('changed');
        if (!setups.has(owner) && setups.size >= 64 && task?.owner !== owner) return problem('active');
        setups.set(owner, Date.now() + 2 * life);
        if (input.action === 'status' && task?.owner !== owner && (!task || task.resumable)) {
          busy = true;
          try {
            const saved = await resume.load();
            if (saved) {
              if (saved.direction !== input.direction || task && task.id !== saved.id) return problem('active');
              if (input.resume === undefined) return problem('resume');
              if (typeof input.resume !== 'string' || input.resume !== saved.code) return problem('resume-denied');
              const next: Task = task ?? { id: saved.id, direction: saved.direction, owner, expires: saved.expires,
                result: { state: 'done', receipt: saved.receipt } };
              if (!task) await resume.reopen(saved, args, next);
              await next.recheck?.verify();
              await next.activation?.verify();
              if (!await resume.save(next)) return problem('changed');
              setups.delete(next.owner);
              next.resumable = true;
              next.owner = owner;
              task = next;
              setups.set(owner, saved.expires);
            } else if (input.resume !== undefined) return problem('changed');
          } catch (error) { return problem(issue(error)); }
          finally { busy = false; }
        }
        if (task && task.owner !== owner) return problem('active');
        if (input.action === 'review' && !task) {
          busy = true;
          try { if (await resume.load()) return problem('active'); }
          catch (error) { return problem(issue(error)); }
          finally { busy = false; }
          // A new review can supersede an abandoned preview. It cannot
          // execute the old plan and never displaces a running operation.
          if (pending?.owner.startsWith('setup:') && pending.owner !== owner) pending = undefined;
          if (recovery && recovery.owner !== owner) recovery = undefined;
        }
        if (input.action === 'review' && input.source && (typeof input.source !== 'string' ||
          path.isAbsolute(input.source) || input.source.split(/[\\/]/u).some(part => !part || part === '..' || part === '.')))
          return problem('source');
        if (input.action === 'recheck') { input = { ...input }; delete input.direction; }
      }
      if (input.action === 'status') {
        if (task) return task.owner === owner ? { body: { id: task.id, direction: task.direction,
          activation: task.activation?.summary, ...task.resumable && { resumable: true }, ...task.result } } : problem('active');
        if (restore) return selector ? { body: { state: 'idle', ...recoveryLocation(env, args['--workspace']) } } : problem('backup-managed');
        try {
          const lineage = input.direction === 'to-emby' ? await readEmbyImportManifest(instance) : undefined;
          const original = lineage?.handoff?.kind === 'emby';
          const template = input.direction === 'to-emby' && (!lineage || original);
          const templatePath = args['--template'] ?? (original && args['--emby'] !== 'auto' ? args['--emby'] : undefined);
          const installations = input.direction === 'to-emby' && (!template || templatePath) ? []
            : await installationChoices(args, input.direction, env).catch(() => []);
          const suggestedName = await suggestFolder(args['--workspace'], input.direction);
          return { body: { state: 'idle', workspace: args['--workspace'],
            ...(['from-jellyfin', 'to-jellyfin'].includes(String(input.direction)) ||
              (input.direction === 'from-emby' || original) && !args['--asset-roots']) && { canHandoff: true },
            ...original && { originalCatalog: true },
            ...!setup && { schema, instance, receiver: args['--ssh-receiver'], instanceReceiver: args['--ssh-instance-receiver'] },
            ...['from-jellyfin', 'from-emby'].includes(String(input.direction)) && {
              canMapMetadata: !args['--metadata-root'], metadataPath: args['--metadata-root'],
            },
            ...suggestedName && { suggestedName }, ...installations.length && { installations },
            ...template && { template: true, templatePath } } };
        } catch { return problem('source'); }
      }
      if (input.action === 'recheck') {
        const active = task;
        if (!active?.recheck || active.owner !== owner || input.id !== active.id || active.result.state !== 'done')
          return problem('changed');
        if (input.confirm !== true || Object.keys(input).some(key => !['action', 'id', 'confirm'].includes(key)))
          return problem('confirm');
        busy = true;
        try {
          if (!await active.recheck()) {
            const { mediaIssues } = active.result.receipt as { mediaIssues?: unknown };
            return { body: { problem: 'mounts', mediaIssues } };
          }
          await remember(active);
          return { body: { id: active.id, direction: active.direction, activation: active.activation?.summary,
            ...active.resumable && { resumable: true }, ...active.result } };
        } catch (error) { return problem(issue(error)); }
        finally { active.expires = Date.now() + 2 * life; busy = false; }
      }
      if (input.action === 'acknowledge') {
        if (!task || task.result.state === 'running' || task.owner !== owner || input.id !== task.id) return problem('changed');
        if (task.resumable) {
          busy = true;
          try { await resume.clear(task.id); }
          catch (error) { return problem(issue(error)); }
          finally { busy = false; }
        }
        task = undefined;
        setups.delete(owner);
        return { body: { state: 'idle' } };
      }
      if (input.action === 'activate') {
        const active = task;
        if (!active?.activation || active.owner !== owner || input.id !== active.id ||
            active.result.state !== 'done' && !(active.result.state === 'failed' && active.result.problem === 'startup'))
          return problem('changed');
        const activation = active.activation;
        if (input.confirm !== true || input.serverId !== activation.summary.serverId ||
          activation.summary.remote && input.remote !== true) return problem('confirm');
        let decided = false;
        busy = true;
        try { await activation.verify(); }
        catch (error) {
          active.expires = Date.now() + 2 * life;
          busy = false;
          return problem(issue(error));
        }
        return { body: { id: active.id, state: 'switching' }, restart: {
          cancel() { if (!decided) { decided = true; busy = false; } },
          commit() {
            if (decided) return;
            decided = true;
            active.activation = undefined;
            const receipt = active.result.receipt;
            active.result = { state: 'running' };
            const failed = async () => {
              active.activation = activation;
              active.result = { state: 'failed', problem: 'startup', receipt };
              try { await remember(active); }
              finally { busy = false; }
            };
            queued = async () => {
              try {
                const change = await activation.prepare(failed);
                return { ...change, async commit() {
                  await change.commit();
                  if (active.resumable) await resume.clear(active.id).catch(() => undefined);
                } };
              }
              catch { await failed(); }
            };
          },
        } };
      }
      if (task) return problem('active');
      busy = true;
      try {
        if (restore) {
          if (!selector) return problem('backup-managed');
          if (pending || recovery && recovery.owner !== owner) return problem('active');
          if (input.action === 'review') {
            recovery = undefined;
            const plan = await reviewRecovery(env, args['--workspace']);
            recovery = { id: randomUUID(), owner, plan, expires: Date.now() + life };
            return { body: { id: recovery.id, backup: recoverySummary(plan) } };
          }
          if (!recovery || input.id !== recovery.id) return problem('changed');
          if (input.action === 'folders') {
            const paths = collectFolders(recovery, recovery.plan.media.filter(row => row.editable).length, input);
            if (!Array.isArray(paths)) return paths;
            const plan = await reviewRecoveryFolders(recovery.plan, paths, instance);
            recovery = { id: randomUUID(), owner, plan, expires: Date.now() + life };
            return { body: { id: recovery.id, backup: recoverySummary(plan) } };
          }
          if (input.action === 'cancel') {
            recovery = undefined;
            setups.delete(owner);
            return { body: { state: 'idle' } };
          }
          if (recovery.draft) return problem('changed');
          if (input.action !== 'execute' || input.confirm !== true || input.maintenance !== true ||
            Object.keys(input).some(key => !['action', 'direction', 'id', 'confirm', 'maintenance', 'allowEmpty'].includes(key)) ||
            recovery.plan.media.some(row => row.status === 'empty') && input.allowEmpty !== true)
            return problem('confirm');
          if (recovery.plan.media.some(row => !row.directoryId)) return problem('mounts');
          const { plan, id } = recovery;
          await verifyRecoveryAdmission(plan);
          recovery = undefined;
          const active: Task = { id, owner, direction: 'from-backup', result: { state: 'running' }, expires: Infinity };
          task = active;
          let decided = false;
          return { body: { id, direction: active.direction, ...active.result }, restart: {
            cancel() {
              if (!decided && task === active) task = undefined;
              decided = true;
            },
            commit() {
              if (decided || task !== active) return;
              decided = true;
              queued = async () => {
                try {
                  const receipt = await executeRecovery(plan, env);
                  active.activation = await planActivation(selector, env, receipt, args['--workspace'], undefined, plan.media, true);
                  active.result = active.activation ? { state: 'done', receipt } : { state: 'failed', receipt, problem: 'changed' };
                } catch (error) {
                  active.result = { state: 'failed', problem: issue(error) };
                } finally { await remember(active); }
              };
            },
          } };
        }
        if (recovery) return problem('active');
        if (input.action === 'review') {
          if (pending && pending.owner !== owner) return problem('active');
          pending = undefined;
          const { direction, name, source, compact, reuse, stopped, port } = input;
          const outbound = direction === 'to-jellyfin' || direction === 'to-emby';
          const target = input.schema === undefined ? (outbound ? schema : 'media_' + randomUUID().replaceAll('-', '')) : input.schema;
          if (outbound && (source || schema !== target || reuse && !session)) return problem('source');
          if (!outbound && target === schema) return problem('schema');
          const root = await directory(args['--workspace']);
          if (root === path.parse(root).root || root.startsWith('\\\\')) return problem('source');
          if (input.receiver !== undefined && typeof input.receiver !== 'boolean' && input.receiver !== 'instance') return problem('receiver');
          const fields = { direction, name, source, schema: target, compact, reuse, stopped, port, metadataFolder: input.metadataFolder,
            managedSetup: setup && !!selector,
            receiver: input.receiver, installation: input.installation, templateFolder: input.templateFolder };
          return reviewed(owner, fields, await planMigration(args, fields, env), localOwner);
        }
        if (!pending || pending.owner !== owner || pending.id !== input.id) return problem('changed');
        const { input: original, plan, id } = pending;
        if (input.action === 'cancel') {
          pending = undefined;
          setups.delete(owner);
          return { body: { state: 'idle' } };
        }
        if (input.action === 'folders') {
          if (!plan.direction.startsWith('from-')) return problem('request');
          const paths = collectFolders(pending, plan.storage?.folders.length ?? 0, input);
          if (!Array.isArray(paths)) return paths;
          const next = await reviewFolders(args, original, plan, paths, env);
          return reviewed(owner, next.input, next.plan, localOwner);
        }
        if (pending.draft) return problem('changed');
        if (input.action === 'accounts') {
          if (setup || plan.direction !== 'to-emby' || !plan.template || plan.metadataMode === 'reuse' ||
            Object.keys(input).some(key => !['action', 'id', 'pairs', 'cursor'].includes(key))) return problem('request');
          const draft = input.cursor === undefined ? new AccountDraft(plan) : pending.accounts;
          if (!draft) return problem('changed');
          const receipt = draft.append(input);
          pending.accounts = draft;
          return { body: { id, ...receipt } };
        }
        const handoff = plan.direction.startsWith('to-') && plan.metadataMode === 'reuse';
        if (input.action !== 'execute' || input.confirm !== true || handoff && !session ||
          input.maintenance !== true || plan.metadataMode === 'reuse' && input.exclusive !== true ||
          original.receiver === true && input.transfer !== true ||
          original.receiver === 'instance' && input.transferInstance !== true) return problem('confirm');
        if (pending.accounts || input.accountCursor !== undefined) {
          if (!pending.accounts || input.users !== undefined) return problem('changed');
          input = { ...input, users: pending.accounts.complete(input.accountCursor) };
        }
        if (setup && plan.direction === 'from-emby' && plan.embyAccounts.length) {
          // All supported administrators retain their original identities.
          // The converter needs one of them to initialize the new instance.
          const admin = plan.embyAccounts.find(a => a.administrator && a.canKeepPassword);
          if (!admin) return problem('original-login');
          input = { ...input, owner: admin.id, useEmbyLogin: true };
        }
        // Client may select only its own matching login. Never accept a
        // password verifier from the wire or keep one in the review plan.
        const keepOwner = input.keepOwner === true;
        if (keepOwner && (!localOwner || !input.owner || matchingOwner(plan, localOwner) !== input.owner)) return problem('owner');
        reviewEmptyFolders(plan, input);
        reviewAccounts(plan, input, keepOwner);
        await verifyLocalDestination(plan);
        if (plan.source) await revalidateMigration(args, original, plan, env);
        const verifier = keepOwner ? localOwner?.verifier : undefined;
        pending = undefined;
        const active: Task = { id, owner, direction: plan.direction, result: { state: 'running' }, expires: Infinity };
        task = active;
        let decided = false;
        return { body: { id, direction: plan.direction, ...active.result }, restart: {
          cancel() {
            if (decided) return;
            decided = true;
            if (task === active) task = undefined;
          },
          commit() {
            if (decided || task !== active) return;
            decided = true;
            queued = async () => {
              const operation: { fence?: Awaited<ReturnType<typeof beginHandoff>>; digest?: string } = {};
              try {
                const receipt = await executeMigration(args, original, plan, input, env, verifier, setup, handoff ? async () => {
                  operation.fence = await beginHandoff(instance);
                  operation.digest = await sealPreferences(env.MEDIAMANAGER_POSTGRES!, plan.schema, plan.serverId);
                } : undefined);
                if (plan.direction === 'from-emby' && plan.metadataMode === 'reuse') {
                  // An unavailable hint only requires manual folder selection.
                  // It must never invalidate an already published installation.
                  await rememberEmbySource(env.MEDIAMANAGER_POSTGRES!, plan.schema, receipt.output, args['--workspace'],
                    plan.source).catch(() => undefined);
                }
                if (operation.fence && session) {
                  if (plan.direction === 'to-jellyfin' && plan.artworkId) {
                    // The native installation has already been published.
                    // Missing size information must never reopen its old writer.
                    await rememberJellyfinHandoff(env.MEDIAMANAGER_POSTGRES!, plan.schema, plan.serverId,
                      receipt.output, plan.artworkId).catch(() => undefined);
                  }
                  const reconnect = plan.direction === 'to-emby' && !await rememberHandoff(env.MEDIAMANAGER_POSTGRES!,
                    plan.schema, receipt.output).then(() => true, () => false);
                  const status = { id, direction: plan.direction, state: 'done' as const,
                    receipt: { ...visibleReceipt(receipt, false), handedOff: true, metadata: plan.metadata, reconnect, managedSetup: !!selector } };
                  const preferences = operation.digest && plan.artworkId ? { digest: operation.digest,
                    storage: await preferenceStorage(plan.direction, path.join(receipt.output, 'data'), plan.artworkId) } : undefined;
                  await operation.fence.seal({ session, expires: Date.now() + 2 * life, status, preferences });
                  active.result = status;
                  return;
                }
                const ownerId = plan.direction === 'from-emby' && typeof input.owner === 'string' ? input.owner : undefined;
                await complete(active, original, plan, receipt, ownerId);
              } catch (error) {
                // Jellyfin creates the outer bundle before it can verify
                // and publish the instance. A staging folder is not live.
                const published = plan.direction === 'to-jellyfin' ? path.join(plan.output, 'instance') : plan.output;
                if (operation.fence && !await exists(published)) await operation.fence.cancel();
                active.result = error instanceof BlockedHandoff
                  ? { state: 'failed', problem: 'handoff-review', receipt: { report: error.report } }
                  : { state: 'failed', problem: issue(error), ...error instanceof MissingJellyfinAsset && error.reference
                    ? { receipt: { missingFile: error.reference } } : {} };
              } finally {
                delete input.password;
                delete input.repeat;
                await remember(active);
              }
            };
          },
        } };
      } catch (error) { return problem(issue(error)); }
      finally { busy = false; }
    },
  };
}
