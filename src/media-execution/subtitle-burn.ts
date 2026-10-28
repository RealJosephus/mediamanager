import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { failureProperty } from '../core/operation-failure.js';
import type { StorageReadHandle } from '../storage/contracts.js';

type BurnableStream = { IsTextSubtitleStream?: boolean; IsExternal?: boolean | null };
type SubtitleBytes = { extension: string; bytes: Uint8Array };

interface SubtitleBurnInputs<Source, Stream extends BurnableStream> {
  bitmapInput(stream: Stream): { format: string; files: ReadonlyArray<{
    name: string;
    open(signal?: AbortSignal): StorageReadHandle | PromiseLike<StorageReadHandle>;
  }> };
  load(source: Source, stream: Stream, mediaPath: string | undefined, signal?: AbortSignal): PromiseLike<SubtitleBytes>;
  fonts(source: Source, mediaPath: string | undefined, signal?: AbortSignal): AsyncIterable<SubtitleBytes>;
}

export async function stageSubtitleBurn<Source, Stream extends BurnableStream>(subtitles: SubtitleBurnInputs<Source, Stream> | undefined,
  source: Source, stream: Stream | null | undefined, mediaPath: string | undefined, signal?: AbortSignal) {
  if (!stream || !stream.IsTextSubtitleStream && !stream.IsExternal) return;
  if (!subtitles) throw new TypeError('Subtitle burn services are unavailable.');
  const root = path.resolve(tmpdir());
  const cwd = await mkdtemp(path.join(root, 'mediamanager-burn-'));
  const release = async () => {
    if (path.dirname(cwd) !== root || !path.basename(cwd).startsWith('mediamanager-burn-')) throw new Error('Invalid subtitle staging directory.');
    await rm(cwd, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  };
  try {
    if (!stream.IsTextSubtitleStream) {
      const { format, files } = subtitles.bitmapInput(stream);
      for (const { name, open } of files) {
        const input = await open(signal);
        try { await pipeline(input.stream, createWriteStream(path.join(cwd, name), { flags: 'wx' }), { signal }); }
        finally { await input.close(); }
      }
      return { cwd, bitmap: { filename: files[0].name, format }, release };
    }
    const { extension, bytes } = await subtitles.load(source, stream, mediaPath, signal);
    const subtitleFile = 'subtitle.' + extension;
    await writeFile(path.join(cwd, subtitleFile), bytes, { flag: 'wx', signal });
    let count = 0;
    for await (const font of subtitles.fonts(source, mediaPath, signal)) {
      if (count === 0) await mkdir(path.join(cwd, 'fonts'));
      await writeFile(path.join(cwd, 'fonts', `${++count}.${font.extension}`), font.bytes, { flag: 'wx', signal });
    }
    return { cwd, filter: 'subtitles=f=' + subtitleFile + (count ? ':fontsdir=fonts' : ''), release };
  } catch (error) {
    try { await release(); }
    catch (cleanup) {
      const message = failureProperty(error, 'message');
      throw new AggregateError([error, cleanup], message === undefined ? undefined : String(message), { cause: error });
    }
    throw error;
  }
}
