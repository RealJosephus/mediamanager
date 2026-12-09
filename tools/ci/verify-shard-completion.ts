import { appendFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isCliEntry } from '../cli-entry.ts';
import { isJsonObject } from '../validation/json-object.ts';
import { progressPrefix, progressRecord } from '../validation/tap-registration-reporter.ts';

export type ShardState = 'passed' | 'failed' | 'timed-out' | 'unscheduled';

export interface ShardReceiptSummary {
  shard: number;
  state: ShardState;
  attempt: number | null;
  outcome: string | null;
  selectedCount: number;
  passedFiles: string[];
  failedFiles: string[];
  skippedFiles: string[];
  incompleteFiles: string[];
  elapsedMilliseconds: number | null;
  errors: string[];
}

export interface PlatformCompletionSummary {
  os: string;
  ok: boolean;
  expectedShards: number;
  discoveredCount: number | null;
  availableCount: number | null;
  shards: ShardReceiptSummary[];
  missingFromUnion: string[];
  duplicateInUnion: string[];
  errors: string[];
}

export interface ShardCompletionReport {
  schemaVersion: 1;
  ok: boolean;
  platforms: PlatformCompletionSummary[];
  errors: string[];
}

interface ParsedScope {
  discovered: string[];
  selected: string[];
  available: string[];
  shardIndex: number;
  shardTotal: number;
  infrastructureErrors: unknown[];
}

async function readJsonFile(filename: string): Promise<unknown | null> {
  try { return JSON.parse(await readFile(filename, 'utf8')); }
  catch { return null; }
}

function parseScope(raw: unknown): ParsedScope | null {
  if (!isJsonObject(raw) || !Array.isArray(raw.selected) || !isJsonObject(raw.sharding)) return null;
  const selected = raw.selected.filter((item): item is string => typeof item === 'string').sort();
  const discovered = Array.isArray(raw.discovered) ? raw.discovered.filter((item): item is string => typeof item === 'string').sort() : [];
  const available = Array.isArray(raw.sharding.available)
    ? raw.sharding.available.filter((item): item is string => typeof item === 'string').sort()
    : selected;
  const shardIndex = typeof raw.sharding.index === 'number' ? raw.sharding.index : 0;
  const shardTotal = typeof raw.sharding.total === 'number' ? raw.sharding.total : 0;
  const infrastructureErrors = Array.isArray(raw.infrastructureErrors) ? raw.infrastructureErrors : [];
  return { discovered, selected, available, shardIndex, shardTotal, infrastructureErrors };
}

function parseFileProgress(stderrText: string, selected: readonly string[]) {
  const selectedSet = new Set(selected);
  const terminal = new Map<string, 'passed' | 'failed' | 'skipped' | 'todo'>();
  for (const rawLine of stderrText.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line.startsWith(progressPrefix)) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(line.slice(progressPrefix.length)); } catch { continue; }
    const record = progressRecord(parsed, selectedSet);
    if (!record || record.kind !== 'file' || record.event === 'start') continue;
    const event = record.event as 'passed' | 'failed' | 'skipped' | 'todo';
    // Once a file fails, preserve its failure status even if later lines appear.
    if (terminal.get(record.file) !== 'failed') terminal.set(record.file, event);
  }
  const passedFiles: string[] = [];
  const failedFiles: string[] = [];
  const skippedFiles: string[] = [];
  const incompleteFiles: string[] = [];
  for (const file of selected) {
    const status = terminal.get(file);
    if (status === 'passed') passedFiles.push(file);
    else if (status === 'failed') failedFiles.push(file);
    else if (status === 'skipped' || status === 'todo') skippedFiles.push(file);
    else incompleteFiles.push(file);
  }
  return { hasProgressEvents: terminal.size > 0, passedFiles, failedFiles, skippedFiles, incompleteFiles };
}

async function resolveShardReceiptDir(artifactDir: string): Promise<string> {
  if (await readJsonFile(path.join(artifactDir, 'scope.json')) !== null) return artifactDir;
  const children = await readdir(artifactDir, { withFileTypes: true }).catch(() => []);
  const candidates = children
    .filter(entry => entry.isDirectory() && entry.name.startsWith('ci-'))
    .map(entry => entry.name)
    .sort()
    .reverse();
  for (const name of candidates) {
    const candidate = path.join(artifactDir, name);
    if (await readJsonFile(path.join(candidate, 'scope.json')) !== null) return candidate;
  }
  return artifactDir;
}

function matchPlatformFromScope(scopeRaw: unknown, platforms: readonly string[]): string | null {
  const scopePlatform = isJsonObject(scopeRaw) && typeof scopeRaw.platform === 'string' ? scopeRaw.platform : null;
  if (scopePlatform === 'linux') return platforms.find(os => /ubuntu|linux/iu.test(os)) ?? (platforms.length === 1 ? platforms[0] : null);
  if (scopePlatform === 'win32') return platforms.find(os => /win/iu.test(os)) ?? (platforms.length === 1 ? platforms[0] : null);
  if (scopePlatform === 'darwin') return platforms.find(os => /mac|darwin/iu.test(os)) ?? (platforms.length === 1 ? platforms[0] : null);
  return platforms.length === 1 ? platforms[0] : null;
}

export async function verifyShardCompletion({
  artifactsDir,
  platforms,
  expectedShards,
  attempt,
}: {
  artifactsDir: string;
  platforms: readonly string[];
  expectedShards: number;
  attempt?: number;
}): Promise<ShardCompletionReport> {
  const entries = await readdir(artifactsDir, { withFileTypes: true }).catch(() => []);
  const artifactPattern = /^validation-(.+)-shard-(\d+)-(\d+)$/u;
  const latestByKey = new Map<string, { dir: string; attempt: number }>();

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const match = artifactPattern.exec(entry.name);
    if (!match) continue;
    const [, os, shardRaw, attemptRaw] = match;
    const shard = Number(shardRaw);
    const runAttempt = Number(attemptRaw);
    if (attempt !== undefined && runAttempt !== attempt) continue;
    const key = `${os}#${shard}`;
    const existing = latestByKey.get(key);
    if (!existing || runAttempt > existing.attempt) {
      latestByKey.set(key, { dir: path.join(artifactsDir, entry.name), attempt: runAttempt });
    }
  }

  if (latestByKey.size === 0) {
    // When actions/download-artifact matches a single artifact via pattern, it
    // extracts that artifact directly into artifactsDir without a wrapper folder.
    const directReceiptDir = await resolveShardReceiptDir(artifactsDir);
    const directScopeRaw = await readJsonFile(path.join(directReceiptDir, 'scope.json'));
    const directScope = parseScope(directScopeRaw);
    const matchedOs = directScope ? matchPlatformFromScope(directScopeRaw, platforms) : null;
    if (directScope && matchedOs && directScope.shardIndex >= 1) {
      latestByKey.set(`${matchedOs}#${directScope.shardIndex}`, { dir: artifactsDir, attempt: attempt ?? 1 });
    }
  }

  const platformReports: PlatformCompletionSummary[] = [];
  const topErrors: string[] = [];

  for (const os of platforms) {
    const shards: ShardReceiptSummary[] = [];
    const platformErrors: string[] = [];
    const unionCounts = new Map<string, number>();
    let expectedAvailable: string[] | null = null;
    let discoveredCount: number | null = null;

    for (let shard = 1; shard <= expectedShards; shard++) {
      const located = latestByKey.get(`${os}#${shard}`);
      if (!located) {
        const message = `${os} shard ${shard}/${expectedShards}: missing validation artifact (unscheduled or runner never uploaded).`;
        platformErrors.push(message);
        shards.push({
          shard,
          state: 'unscheduled',
          attempt: null,
          outcome: null,
          selectedCount: 0,
          passedFiles: [],
          failedFiles: [],
          skippedFiles: [],
          incompleteFiles: [],
          elapsedMilliseconds: null,
          errors: [message],
        });
        continue;
      }

      const receiptDir = await resolveShardReceiptDir(located.dir);
      const scopeRaw = await readJsonFile(path.join(receiptDir, 'scope.json'));
      const resultRaw = await readJsonFile(path.join(receiptDir, 'result.json'));
      const strictResultRaw = await readJsonFile(path.join(receiptDir, 'strict', 'result.json'));
      const stderrText = await readFile(path.join(receiptDir, 'strict', 'stderr.txt'), 'utf8').catch(() => '');

      const scope = parseScope(scopeRaw);
      const shardErrors: string[] = [];
      if (!scope) {
        const message = `${os} shard ${shard}: missing or invalid scope.json.`;
        shardErrors.push(message);
        platformErrors.push(message);
        shards.push({
          shard,
          state: 'failed',
          attempt: located.attempt,
          outcome: isJsonObject(resultRaw) && typeof resultRaw.outcome === 'string' ? resultRaw.outcome : null,
          selectedCount: 0,
          passedFiles: [],
          failedFiles: [],
          skippedFiles: [],
          incompleteFiles: [],
          elapsedMilliseconds: null,
          errors: shardErrors,
        });
        continue;
      }

      if (scope.shardIndex !== shard || scope.shardTotal !== expectedShards) {
        shardErrors.push(`${os} shard ${shard}: scope sharding mismatch (${scope.shardIndex}/${scope.shardTotal}, expected ${shard}/${expectedShards}).`);
      }
      if (scope.infrastructureErrors.length > 0) {
        shardErrors.push(`${os} shard ${shard}: ${scope.infrastructureErrors.length} infrastructure error(s) in scope.json.`);
      }
      if (discoveredCount === null) discoveredCount = scope.discovered.length;
      if (expectedAvailable === null) expectedAvailable = scope.available;
      else if (JSON.stringify(expectedAvailable) !== JSON.stringify(scope.available)) {
        shardErrors.push(`${os} shard ${shard}: available test set differs from earlier shard.`);
      }
      for (const file of scope.selected) unionCounts.set(file, (unionCounts.get(file) ?? 0) + 1);

      const resultObj = isJsonObject(resultRaw) ? resultRaw : null;
      const strictObj = isJsonObject(strictResultRaw) ? strictResultRaw : null;
      const outcome = resultObj && typeof resultObj.outcome === 'string' ? resultObj.outcome : null;
      const timedOut = resultObj?.timedOut === true;
      const cancelled = resultObj?.cancelled === true;
      const elapsedMilliseconds = resultObj && typeof resultObj.elapsedMilliseconds === 'number'
        ? resultObj.elapsedMilliseconds : null;
      const strictPassed = strictObj?.outcome === 'passed'
        && strictObj?.executed === true
        && isJsonObject(strictObj.counts)
        && strictObj.counts.fail === 0
        && strictObj.counts.skipped === 0
        && Array.isArray(strictObj.selected)
        && JSON.stringify([...strictObj.selected].sort()) === JSON.stringify(scope.selected);

      const progress = parseFileProgress(stderrText, scope.selected);
      let passedFiles = progress.passedFiles;
      let failedFiles = progress.failedFiles;
      let skippedFiles = progress.skippedFiles;
      let incompleteFiles = progress.incompleteFiles;

      if (outcome === 'not-applicable' && scope.selected.length === 0) {
        incompleteFiles = [];
      } else if (!progress.hasProgressEvents && outcome === 'passed' && strictPassed) {
        passedFiles = [...scope.selected];
        incompleteFiles = [];
      }

      if (timedOut) shardErrors.push(`${os} shard ${shard}: timed out (${incompleteFiles.length} incomplete file(s)).`);
      if (cancelled) shardErrors.push(`${os} shard ${shard}: cancelled before completion.`);
      if (failedFiles.length > 0) shardErrors.push(`${os} shard ${shard}: ${failedFiles.length} failed test file(s).`);
      if (skippedFiles.length > 0) shardErrors.push(`${os} shard ${shard}: ${skippedFiles.length} skipped/todo test file(s).`);
      if (incompleteFiles.length > 0) shardErrors.push(`${os} shard ${shard}: ${incompleteFiles.length} selected file(s) produced no terminal outcome.`);
      if (outcome !== 'passed' && outcome !== 'not-applicable') {
        shardErrors.push(`${os} shard ${shard}: non-passing result outcome (${outcome ?? 'missing'}).`);
      }

      let state: ShardState;
      if (shardErrors.length === 0) state = 'passed';
      else if (timedOut || (incompleteFiles.length > 0 && failedFiles.length === 0 && !cancelled)) state = 'timed-out';
      else state = 'failed';

      platformErrors.push(...shardErrors);
      shards.push({
        shard,
        state,
        attempt: located.attempt,
        outcome,
        selectedCount: scope.selected.length,
        passedFiles,
        failedFiles,
        skippedFiles,
        incompleteFiles,
        elapsedMilliseconds,
        errors: shardErrors,
      });
    }

    const expectedSet = new Set(expectedAvailable ?? []);
    const missingFromUnion = [...expectedSet].filter(file => !unionCounts.has(file)).sort();
    const duplicateInUnion = [...unionCounts.entries()].filter(([, count]) => count > 1).map(([file]) => file).sort();
    if (missingFromUnion.length > 0) {
      platformErrors.push(`${os}: ${missingFromUnion.length} available test file(s) missing from shard union.`);
    }
    if (duplicateInUnion.length > 0) {
      platformErrors.push(`${os}: ${duplicateInUnion.length} duplicate test file(s) across shards.`);
    }

    const platformOk = platformErrors.length === 0 && shards.every(shard => shard.state === 'passed');
    if (!platformOk) topErrors.push(...platformErrors);
    platformReports.push({
      os,
      ok: platformOk,
      expectedShards,
      discoveredCount,
      availableCount: expectedAvailable?.length ?? null,
      shards,
      missingFromUnion,
      duplicateInUnion,
      errors: platformErrors,
    });
  }

  return {
    schemaVersion: 1,
    ok: topErrors.length === 0 && platformReports.every(platform => platform.ok),
    platforms: platformReports,
    errors: topErrors,
  };
}

export function formatShardCompletionMarkdown(report: ShardCompletionReport): string {
  const lines = [
    '## Cross-platform shard completion summary',
    '',
    `Overall status: **${report.ok ? 'passed' : 'failed'}**`,
    '',
    '| Platform | Shard | State | Selected | Passed | Failed | Incomplete | Duration |',
    '| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const platform of report.platforms) {
    for (const shard of platform.shards) {
      const duration = shard.elapsedMilliseconds === null ? '-' : `${Math.round(shard.elapsedMilliseconds / 1000)}s`;
      lines.push(
        `| ${platform.os} | ${shard.shard}/${platform.expectedShards} | ${shard.state} | ${shard.selectedCount} | ${shard.passedFiles.length} | ${shard.failedFiles.length} | ${shard.incompleteFiles.length} | ${duration} |`,
      );
    }
  }
  const details: string[] = [];
  for (const platform of report.platforms) {
    if (platform.missingFromUnion.length) {
      details.push(`- **${platform.os} missing from union (${platform.missingFromUnion.length})**: ${platform.missingFromUnion.slice(0, 10).join(', ')}`);
    }
    for (const shard of platform.shards) {
      if (shard.failedFiles.length) {
        details.push(`- **${platform.os} shard ${shard.shard} failed (${shard.failedFiles.length})**: ${shard.failedFiles.slice(0, 10).join(', ')}`);
      }
      if (shard.incompleteFiles.length) {
        details.push(`- **${platform.os} shard ${shard.shard} incomplete (${shard.incompleteFiles.length})**: ${shard.incompleteFiles.slice(0, 10).join(', ')}`);
      }
    }
  }
  if (details.length) lines.push('', '### Incomplete or failed files', '', ...details);
  lines.push('');
  return lines.join('\n');
}

function parseCliArgs(argv: readonly string[]) {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i], value = argv[i + 1];
    if (!flag?.startsWith('--') || value === undefined) throw new Error(`Invalid argument: ${flag ?? ''}`);
    values.set(flag.slice(2), value);
  }
  const artifactsDir = values.get('artifacts');
  const platformsRaw = values.get('platforms');
  const shardsRaw = values.get('shards');
  const output = values.get('output');
  if (!artifactsDir || !platformsRaw || !shardsRaw) {
    throw new Error('Usage: node tools/ci/verify-shard-completion.ts --artifacts <dir> --platforms <csv> --shards <n> [--output <json>]');
  }
  const platforms = platformsRaw.split(',').map(value => value.trim()).filter(Boolean);
  const expectedShards = Number(shardsRaw);
  if (!platforms.length || !Number.isInteger(expectedShards) || expectedShards < 1) {
    throw new Error('Platforms must be non-empty and shards must be a positive integer.');
  }
  return { artifactsDir: path.resolve(artifactsDir), platforms, expectedShards, output: output ? path.resolve(output) : null };
}

if (isCliEntry(import.meta)) {
  const args = parseCliArgs(process.argv.slice(2));
  const report = await verifyShardCompletion(args);
  if (args.output) {
    await mkdir(path.dirname(args.output), { recursive: true });
    await writeFile(args.output, JSON.stringify(report, null, 2) + '\n');
  }
  const markdown = formatShardCompletionMarkdown(report);
  process.stdout.write(markdown);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, markdown);
  const typecheckResult = process.env.MEDIAMANAGER_CI_TYPECHECK_RESULT;
  const typecheckOk = !typecheckResult || typecheckResult === 'success';
  process.exitCode = report.ok && typecheckOk ? 0 : 2;
}
