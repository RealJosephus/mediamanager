import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { verifyRuntimePortability } from '../../tools/release/check-runtime-portability.ts';
import { cleanStaleOutputs } from '../../tools/build.ts';
import { analyzeJavaScriptDependencies } from '../../tools/validation/inventory.ts';
import { registerSystemLifecycleRoutes } from '../../src/http/system-lifecycle-routes.js';
import type { RouteOptions, RoutePublicContext } from '../../src/http/route-contracts.js';

test('§5.9 T-1: verifyRuntimePortability fails instead of skipping checks when manifest.dependencies is missing', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mm-portability-t1-'));
  const commit = '0123456789abcdef0123456789abcdef01234567';
  try {
    const manifest = {
      candidate: { commit },
      files: [{ path: 'src/a.ts', sha256: 'a'.repeat(64) }, { path: 'src/a.js', sha256: 'b'.repeat(64) }],
    };
    const manifestBytes = Buffer.from(JSON.stringify(manifest), 'utf8');
    const sha256 = createHash('sha256').update(manifestBytes).digest('hex');
    for (const targetOs of ['ubuntu-24.04', 'windows-2025', 'macos-15']) {
      const root = path.join(dir, `release-materials-${targetOs}-${commit}-1`);
      await mkdir(path.join(root, 'release-package'), { recursive: true });
      await writeFile(path.join(root, 'release-package', 'release.json'), manifestBytes);
      await writeFile(path.join(root, 'release-package.receipt.json'), JSON.stringify({
        candidate: { commit },
        manifest: { sha256, bytes: manifestBytes.length },
      }));
    }
    await assert.rejects(
      verifyRuntimePortability(dir, commit),
      /Missing manifest\.dependencies/i,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('§5.9: cleanStaleOutputs canonicalizes build root and removes only generated stale JS outputs', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mm-clean-stale-'));
  try {
    await mkdir(path.join(root, 'src'), { recursive: true });
    const stale = path.join(root, 'src', 'obsolete.js');
    const handWritten = path.join(root, 'src', 'manual.js');
    await writeFile(stale, '// Generated from src/obsolete.ts by tools/build.ts.\nexport const x = 1;\n');
    await writeFile(handWritten, 'export const manual = true;\n');

    await cleanStaleOutputs(root);

    await assert.rejects(access(stale), { code: 'ENOENT' });
    assert.equal(await readFile(handWritten, 'utf8'), 'export const manual = true;\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('§5.9: CI workflows set job timeouts and prepare-http-filter-reference uses TypeScript reference-inputs', async () => {
  const wallTime = await readFile(path.resolve('.github/workflows/native-wall-time.yml'), 'utf8');
  assert.match(wallTime, /compare:[\s\S]*?timeout-minutes:\s*\d+/u);

  const releasePkg = await readFile(path.resolve('.github/workflows/release-package.yml'), 'utf8');
  assert.match(releasePkg, /compare-runtime:[\s\S]*?timeout-minutes:\s*\d+/u);

  const filterRef = await readFile(path.resolve('tools/compat/prepare-http-filter-reference.mjs'), 'utf8');
  assert.match(filterRef, /reference-inputs\.ts/u);
  assert.doesNotMatch(filterRef, /reference-inputs\.js/u);
  await assert.rejects(access(path.resolve('tools/compat/reference-inputs.js')), { code: 'ENOENT' });
});

test('§6: /System/Restart requires a known local remote address and fails closed when remoteEndPoint is missing', () => {
  let restartPublic: ((context: RoutePublicContext) => boolean) | undefined;
  registerSystemLifecycleRoutes(
    ((_method: string, routePath: string, _handler: unknown, options?: RouteOptions<unknown, unknown, Record<string, string | undefined>>) => {
      if (routePath === '/System/Restart' && typeof options?.public === 'function') {
        restartPublic = options.public;
      }
    }) as Parameters<typeof registerSystemLifecycleRoutes>[0],
    {},
  );
  assert.ok(restartPublic, 'Restart route must register a public local-access predicate');
  const missingAddress = { socket: { remoteAddress: undefined }, headers: {} } as unknown as IncomingMessage;
  const loopbackAddress = { socket: { remoteAddress: '127.0.0.1' }, headers: {} } as unknown as IncomingMessage;
  const publicAddress = { socket: { remoteAddress: '203.0.113.10' }, headers: {} } as unknown as IncomingMessage;

  assert.equal(restartPublic({ request: missingAddress, query: new URLSearchParams(), params: {} }), false);
  assert.equal(restartPublic({ request: loopbackAddress, query: new URLSearchParams(), params: {} }), true);
  assert.equal(restartPublic({ request: publicAddress, query: new URLSearchParams(), params: {} }), false);
});

test('inventory analyzer applies host and media-execution special cases identically for TypeScript and generated JavaScript', async () => {
  for (const base of ['src/plugins/host', 'src/media-execution/process']) {
    const tsSource = await readFile(path.resolve(`${base}.ts`), 'utf8');
    const jsSource = await readFile(path.resolve(`${base}.js`), 'utf8');
    const tsAnalysis = analyzeJavaScriptDependencies(tsSource, { sourcePath: `${base}.ts` });
    const jsAnalysis = analyzeJavaScriptDependencies(jsSource, { sourcePath: `${base}.js` });
    assert.deepEqual(tsAnalysis.unresolvedImports, jsAnalysis.unresolvedImports, `${base} unresolvedImports mismatch`);
    assert.deepEqual(tsAnalysis.unresolvedExecutables, jsAnalysis.unresolvedExecutables, `${base} unresolvedExecutables mismatch`);
  }
});
