import { createHash } from 'node:crypto';
import { failureProperty } from '../core/operation-failure.js';
import { readBlurayDiscInfo, verifyBlurayDiscInfo } from '../storage/bluray-disc-info.js';
import { getDvdMediaFiles, verifyDvdMediaFiles } from '../storage/dvd-media-files.js';
import { StorageError } from '../storage/errors.js';
import { probeRaw } from '../storage/ffprobe.js';
import { normalizeProbe } from '../storage/probe-normalizer.js';
import type { MediaEncoder } from '../playback/media-encoder.js';
import type { ProbeLease, ProbeReadBridge } from '../storage/probe-bridge.js';
import type { VirtualFileSystem } from '../storage/vfs.js';

type DiscStorage = Pick<VirtualFileSystem, 'stat' | 'openRead' | 'list' | 'capabilities'>;

export async function resolveDiscInput(vfs: DiscStorage, videoType: string | number | null | undefined, virtualPath: string, signal?: AbortSignal) {
  const disc = videoType === 'Dvd' ? await getDvdMediaFiles(vfs, virtualPath, { signal }) : await readBlurayDiscInfo(vfs, virtualPath, { signal });
  const files = Array.isArray(disc) ? disc : disc?.files;
  if (!disc || !files?.length) throw new StorageError('invalid-response', 'The disc has no playable files.');
  const version = files.every(file => vfs.capabilities(file.virtualPath).reliableVersion && file.version != null)
    ? createHash('sha256').update(JSON.stringify(files.map(file => [file.virtualPath, file.version]))).digest('hex') : null;
  const verify = (signal?: AbortSignal) => Array.isArray(disc) ? verifyDvdMediaFiles(vfs, virtualPath, disc, { signal })
    : verifyBlurayDiscInfo(vfs, disc, { signal });
  return { files, version, verify };
}

function seconds(ticks: bigint) {
  const fraction = String(ticks % 10000000n).padStart(7, '0').replace(/0+$/u, '');
  const whole = String(ticks / 10000000n);
  return fraction ? `${whole}.${fraction}` : whole;
}

export async function leaseDiscInput(bridge: Pick<ProbeReadBridge, 'lease' | 'leaseBuffer'>,
  disc: Awaited<ReturnType<typeof resolveDiscInput>>, encoder: Pick<MediaEncoder, 'probePath' | 'probeThreads' | 'environment'>,
  { signal, expiresInMs, concatProtocol = false }: { signal?: AbortSignal; expiresInMs?: number | null; concatProtocol?: boolean }) {
  const leases: ProbeLease[] = [], lines: string[] = [];
  const release = async () => {
    const results = await Promise.allSettled(leases.map(lease => lease.release()));
    const errors: unknown[] = results.filter(result => result.status === 'rejected').map(result => result.reason);
    if (errors.length) throw new AggregateError(errors, 'Disc input leases could not finish.');
  };
  try {
    for (const file of disc.files) {
      const version = file.version ?? undefined;
      let duration;
      if (!concatProtocol) {
        const probe = await probeRaw(bridge, file.virtualPath, { executable: encoder.probePath, environment: encoder.environment,
          threads: encoder.probeThreads, version, signal });
        if (!probe) throw new StorageError('invalid-response', 'A disc segment did not return probe metadata.');
        const ticks = normalizeProbe(probe.raw).RunTimeTicks;
        if (ticks == null || ticks < 0n) throw new StorageError('invalid-response', 'A disc segment has no usable duration.');
        duration = seconds(ticks);
      }
      const lease = await bridge.lease(file.virtualPath, { version, signal, expiresInMs });
      leases.push(lease);
      if (duration !== undefined) lines.push(`file '${lease.url}'`, `duration ${duration}`);
    }
    await disc.verify(signal);
    if (!concatProtocol) leases.push(await bridge.leaseBuffer(Buffer.from(lines.join('\n') + '\n'), { signal, expiresInMs }));
    const url = concatProtocol && leases.length > 1 ? `concat:${leases.map(lease => lease.url).join('|')}` : leases[leases.length - 1].url;
    const redact = (text: string) => leases.reduce((value, lease) => value.replaceAll(lease.url, '[private source]'), text);
    return { url, release, redact };
  } catch (error) {
    try { await release(); }
    catch (cleanup) {
      const message = failureProperty(error, 'message');
      throw Object.assign(new AggregateError([error, cleanup], message === undefined ? undefined : String(message), { cause: error }),
        { code: failureProperty(error, 'code') });
    }
    throw error;
  }
}
