import type { NativeTextCell } from '../../../src/database/native-text.js';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { stopNativeReference } from '../../../tools/compat/native-shutdown.ts';
import { resolveNativeTools, verifyNativeProcessInputs } from '../../../tools/compat/native-process-inputs.ts';
import { prepareNativeApplicationData } from '../../../tools/validation/native-application-data.ts';
import { validationExecutable } from '../../../tools/validation/paths.ts';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

const json = (value: unknown) => JSON.stringify(value, (_, entry) => typeof entry === 'bigint' ? entry.toString() : entry, 2);

export type ReferenceLaunch = (input: { root: string; dotnet: string; args: string[]; runtimeEnvironment: NodeJS.ProcessEnv }) =>
  ChildProcessByStdio<null, Readable, Readable>;

export async function startNative(root: string, port: number, token: string | number | bigint | true | NativeTextCell | NodeJS.NonSharedUint8Array | Buffer<ArrayBufferLike>,
  { evidenceDirectory, evidenceName = 'native-process', launch }: {
    evidenceDirectory?: string; evidenceName?: string; launch?: ReferenceLaunch;
  } = {}) {
  root = path.resolve(root);
  if (typeof evidenceDirectory !== 'string' || !evidenceDirectory) throw new TypeError('A native evidence directory outside the instance is required');
  evidenceDirectory = path.resolve(evidenceDirectory);
  const evidenceRelative = path.relative(root, evidenceDirectory);
  if (evidenceRelative === '' || (!path.isAbsolute(evidenceRelative) && evidenceRelative !== '..' && !evidenceRelative.startsWith(`..${path.sep}`))) {
    throw new Error('Native process evidence must be written outside the instance root');
  }
  if (!/^[A-Za-z0-9_-]+$/u.test(evidenceName)) throw new TypeError('Invalid native process evidence name');
  const dll = path.resolve(process.env.MEDIAMANAGER_JELLYFIN_DLL!);
  const { dotnet, ffmpeg, executables } = await resolveNativeTools();
  const { runtimeEnvironment, subtitleEditDataDirectory } = await prepareNativeApplicationData(root);
  const args = [dll, '--nowebclient', '--datadir', path.join(root, 'data'), '--configdir', path.join(root, 'config'), '--cachedir', path.join(root, 'cache'), '--logdir', path.join(root, 'log'), '--ffmpeg', ffmpeg];
  const childEnvironment = { ...process.env, ...runtimeEnvironment, MEDIAMANAGER_DOTNET: dotnet };
  const child = launch ? launch({ root, dotnet, args, runtimeEnvironment }) :
    spawn(validationExecutable('dotnet', childEnvironment), args, { cwd: root, env: childEnvironment,
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const output: Uint8Array<ArrayBufferLike>[] = []; child.stdout.on('data', chunk => output.push(chunk)); child.stderr.on('data', chunk => output.push(chunk));
  let error; child.on('error', failure => error = failure);
  const baseUrl = `http://127.0.0.1:${port}`;
  let stopped: Promise<Readonly<Awaited<ReturnType<typeof import('../../../tools/compat/native-shutdown.ts').stopNativeReference>>>>, receipt: Readonly<{ pid: number | undefined; shutdownStatus: number | null; forced: boolean; exitCode: number | null; signalCode: NodeJS.Signals | null; stopped: boolean; }>, inputFailure: unknown;
  const stop = () => stopped ??= stopNativeReference(child, async () => {
    const response = await fetch(baseUrl + '/System/Shutdown', { method: 'POST', headers: { Authorization: `MediaBrowser Token="${token}"` }, signal: AbortSignal.timeout(3000) });
    await response.body?.cancel();
    return response.status;
  }, async outcome => {
    let inputVerification;
    try {
      await verifyNativeProcessInputs({ executables, subtitleEditDataDirectory });
      inputVerification = { unchanged: true };
    } catch (failure) {
      inputFailure = failure;
      inputVerification = { unchanged: false, failure: String(failure) };
    }
    await writeFile(path.join(evidenceDirectory, `${evidenceName}.log`), Buffer.concat(output).toString().replaceAll((token as string | RegExp), '[isolated token redacted]'));
    await writeFile(path.join(evidenceDirectory, `${evidenceName}.json`), json({ executable: dotnet, args, port,
      executables, runtimeEnvironment, subtitleEditDataDirectory, inputVerification, ...outcome }));
  }).then(outcome => {
    // Preserve shutdown failure as the primary error; input checks are recorded
    // in either case but fail a clean shutdown only after its receipt is saved.
    if (inputFailure) throw inputFailure;
    return receipt = Object.freeze(structuredClone(outcome));
  });
  const assertStopped = async () => {
    if (!stopped) throw new Error('Native Jellyfin has not completed its owned shutdown');
    await stopped;
    if (child.exitCode !== receipt.exitCode || child.signalCode !== receipt.signalCode
      || receipt.exitCode !== 0 || receipt.signalCode !== null || receipt.stopped !== true) {
      throw new Error('Native Jellyfin no longer matches its clean shutdown receipt');
    }
    return structuredClone(receipt);
  };
  try {
    for (let attempt = 0; attempt < 600; attempt++) {
      if (error) throw error;
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`Isolated Jellyfin exited before readiness: ${child.exitCode ?? child.signalCode}`);
      }
      try {
        const ready = await fetch(baseUrl + '/System/Info', { headers: { Authorization: `MediaBrowser Token="${token}"` }, signal: AbortSignal.timeout(500) });
        await ready.body?.cancel();
        if (ready.ok && Buffer.concat(output).includes(Buffer.from('Main: Startup complete'))) return { baseUrl, stop, assertStopped, instanceRoot: root };
      } catch {}
      await delay(100);
    }
    throw new Error('Isolated Jellyfin did not become ready');
  } catch (failure) { await stop(); throw failure; }
}
