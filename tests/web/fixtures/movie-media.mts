import { fixtureValue } from '../../helpers/required-fixture.ts';
import assert from 'node:assert/strict';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { prepareOriginal, runMediaTool, sha256 } from './live-tv/scenario.mts';

interface RationalTime { n: bigint; d: bigint }
const subtract = (left: RationalTime, right: RationalTime): RationalTime => ({ n: left.n * right.d - right.n * left.d, d: left.d * right.d });
const add = (left: RationalTime, right: RationalTime): RationalTime => ({ n: left.n * right.d + right.n * left.d, d: left.d * right.d });
const time = (ticks: string | number | bigint | boolean, clock: string) => {
  const [n, d] = clock.split('/').map(BigInt);
  return { n: BigInt(ticks) * n, d };
};
const decimalTime = (value: string) => {
  assert.match(value, /^\d+(?:\.\d+)?$/u);
  const [whole, fraction = ''] = value.split('.'), d = 10n ** BigInt(fraction.length);
  return { n: BigInt(whole) * d + BigInt(fraction || '0'), d };
};
function sameTime(expected: RationalTime, actual: RationalTime, resolution: RationalTime, label: string) {
  const difference = subtract(actual, expected);
  const magnitude = difference.n < 0n ? -difference.n : difference.n;
  assert.ok(magnitude * resolution.d <= resolution.n * difference.d, label);
}

export type EncoderMovie = 'video-transcode' | 'audio-transcode' | 'remux';

/** Exercise independent video, audio and container decisions using the real device profile. */
export async function prepareEncoderMovie(mode: EncoderMovie, filename: string, preparation: { mediaPreparation?: unknown }, signal?: AbortSignal) {
  const commands: import('../../helpers/media-tool.ts').MediaToolRun[] = [];
  const video = mode === 'video-transcode' ? 'mpeg2video' : 'h264';
  const audio = mode === 'audio-transcode' ? 'pcm_s16le' : 'aac';
  const evidence = preparation.mediaPreparation = { original: { video, audio }, commands,
    encodingExecuted: true, productionRemuxExecuted: false };
  await runMediaTool('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-n',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
    '-map', '0:v:0', '-map', '1:a:0', '-t', '90',
    ...(video === 'h264' ? ['-c:v', 'libx264', '-preset', 'ultrafast', '-profile:v', 'baseline'] : ['-c:v', video]),
    '-threads:v', '2', '-b:v', '600k', '-g', '25', '-bf', '0', '-c:a', audio, filename], commands, signal);
  const probe = JSON.parse((await runMediaTool('ffprobe', ['-v', 'error', '-show_entries',
    'stream=codec_name,codec_type,width,height:format=duration', '-of', 'json', filename], commands, signal)).toString());
  assert.deepEqual(probe.streams.map((stream: { codec_name: string }) => stream.codec_name), [video, audio]);
  assert.ok(Math.abs(Number(probe.format.duration) - 90) < 0.1);
  return evidence;
}

/** Repeat existing compressed packets into a longer, independently identified MP4. */
export async function prepareMovieMedia({ root, filename, preparation, signal, alternateAudio = false }: {
  root: string; filename: string; preparation: { mediaPreparation?: unknown }; signal?: AbortSignal; alternateAudio?: boolean;
}) {
  const originalReport = {}, commands: import('../../helpers/media-tool.ts').MediaToolRun[] = [];
  const evidence = preparation.mediaPreparation = { original: originalReport, commands,
    encodingExecuted: false, productionRemuxExecuted: false };
  let original: Awaited<ReturnType<typeof prepareOriginal>> | undefined, failed = false, failure;
  try {
    signal?.throwIfAborted();
    original = await prepareOriginal((originalReport as Parameters<typeof prepareOriginal>[0]), { signal });
    signal?.throwIfAborted();
    const relative = path.relative(await realpath(root), path.resolve(filename));
    assert.ok(relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
    assert.equal(path.basename(filename), 'Web feature (2026).mp4');
    const probe = async (target: string) => JSON.parse((await runMediaTool('ffprobe', ['-v', 'error', '-show_streams', '-show_format',
      '-show_packets', '-show_data_hash', 'sha256', '-show_entries',
      'stream=index,codec_name,codec_type,profile,level,width,height,pix_fmt,channels,sample_rate,time_base,duration:stream_tags=language:stream_disposition=default:format=format_name,duration,size:packet=stream_index,pts,dts,duration,size,flags,data_hash',
      '-of', 'json', target], commands, signal)).toString('utf8'));
    const source = await probe(original.filename), duration = Number(source.format.duration);
    assert.ok(Number.isFinite(duration) && duration > 12);
    const repetitions = Math.ceil(90 / duration);
    assert.ok(repetitions > 0 && repetitions <= 8);
    const list = path.join(path.dirname(original.filename), 'movie.ffconcat');
    const declaredDuration = source.format.duration, durationTime = decimalTime(declaredDuration);
    const body = 'ffconcat version 1.0\n' + ("file 'original.mp4'\nduration " + declaredDuration + '\n').repeat(repetitions);
    await writeFile(list, body, { flag: 'wx' });
    (evidence as typeof evidence & { concat: unknown }).concat = { repetitions, duration: declaredDuration, bytes: Buffer.byteLength(body), sha256: sha256(Buffer.from(body)) };
    await runMediaTool('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-n', '-f', 'concat',
      '-auto_convert', '0', '-i', list, '-map', '0:v:0', '-map', '0:a:0',
      // Exercise competing track metadata without re-encoding or replacing the audio packets.
      ...alternateAudio ? ['-map', '0:a:0'] : [], '-c:v', 'copy', '-c:a', 'copy', '-sn', '-dn', '-map_metadata', '-1',
      ...alternateAudio ? ['-metadata:s:a:0', 'language=spa', '-metadata:s:a:1', 'language=por',
        '-disposition:a:0', 'default', '-disposition:a:1', '0'] : [],
      '-movflags', '+faststart', filename], commands, signal);
    const output = await probe(filename), bytes = await readFile(filename);
    (evidence as typeof evidence & { probes: unknown }).probes = { source, output };
    assert.equal(output.streams.length, alternateAudio ? 3 : 2);
    if (alternateAudio) {
      const [, first, second] = output.streams;
      assert.deepEqual([first.codec_type, first.tags.language, first.disposition.default], ['audio', 'spa', 1]);
      assert.deepEqual([second.codec_type, second.tags.language, second.disposition.default], ['audio', 'por', 0]);
    }
    assert.ok(bytes.length > 0 && bytes.length < 16 * 1024 * 1024);
    assert.ok(Number(output.format.duration) >= 90, 'The real movie must support the unchanged resume policy and UI playback window.');
    const videoBefore = source.streams.find((stream: { codec_type: string }) => stream.codec_type === 'video'), videoAfter = output.streams.find((stream: { codec_type: string }) => stream.codec_type === 'video');
    const originalVideo = source.packets.filter((packet: { stream_index: unknown }) => packet.stream_index === videoBefore.index);
    const copiedVideo = output.packets.filter((packet: { stream_index: unknown }) => packet.stream_index === videoAfter.index);
    assert.ok(originalVideo.length > 0); assert.equal(copiedVideo.length, originalVideo.length * repetitions);
    const originalOrigin = time(originalVideo[0].pts, videoBefore.time_base);
    const copiedOrigin = time(copiedVideo[0].pts, videoAfter.time_base);
    (fixtureValue(evidence, "concat") as { timeline: unknown }).timeline = [];
    for (let repeat = 0; repeat < repetitions; repeat++) {
      const first = copiedVideo[repeat * originalVideo.length];
      const actual = subtract(time(first.pts, videoAfter.time_base), copiedOrigin);
      const expected = { ...durationTime, n: durationTime.n * BigInt(repeat) };
      const resolution = add(time(2, videoAfter.time_base), { n: BigInt(repeat), d: durationTime.d });
      sameTime(expected, actual, resolution, 'Repeated video packets must follow the declared concat timeline.');
      (fixtureValue(evidence, "concat", "timeline") as unknown[]).push({ repeat, videoPts: first.pts, videoTimeBase: videoAfter.time_base,
        expectedElapsed: expected.n + '/' + expected.d, actualElapsed: actual.n + '/' + actual.d });
    }
    const packetEvidence: Array<{ type: string; sourcePackets: unknown; outputPackets: unknown; payloadManifestSha256: string; source: unknown; output: unknown }> = [];
    assert.equal(output.streams.filter((stream: { codec_type: string }) => stream.codec_type === 'video').length, 1);
    for (const after of output.streams) {
      const type = after.codec_type;
      assert.ok(type === 'audio' || type === 'video');
      const before = source.streams.find((stream: { codec_type: string }) => stream.codec_type === type);
      for (const key of ['codec_name', 'profile', ...(type === 'video' ? ['level', 'width', 'height', 'pix_fmt'] : ['channels', 'sample_rate'])]) {
        assert.deepEqual(after[key], before[key], type + ':' + key);
      }
      const originals = source.packets.filter((packet: { stream_index: unknown }) => packet.stream_index === before.index);
      const copied = output.packets.filter((packet: { stream_index: unknown }) => packet.stream_index === after.index);
      assert.ok(originals.length > 0); assert.equal(copied.length, originals.length * repetitions);
      const resolution = add(add(time(1, before.time_base), time(1, after.time_base)),
        add(time(1, videoBefore.time_base), time(1, videoAfter.time_base)));
      for (let repeat = 0; repeat < repetitions; repeat++) {
        const reference = time(copiedVideo[repeat * originalVideo.length].pts, videoAfter.time_base);
        for (let index = 0; index < originals.length; index++) {
          const expected = originals[index], actual = copied[repeat * originals.length + index];
          assert.equal(actual.size, expected.size); assert.equal(actual.data_hash, expected.data_hash);
          assert.equal(actual.flags, expected.flags);
          for (const field of ['pts', 'dts']) sameTime(subtract(time(expected[field], before.time_base), originalOrigin),
            subtract(time(actual[field], after.time_base), reference), resolution, type + ':' + repeat + ':' + index + ':' + field);
          assert.ok(BigInt(actual.duration) > 0n);
          const previous = copied[repeat * originals.length + index - 1];
          if (previous) assert.ok(BigInt(actual.dts) > BigInt(previous.dts), 'Repeated packets must retain a progressing decode timeline.');
        }
      }
      packetEvidence.push({ type, sourcePackets: originals.length, outputPackets: copied.length,
        payloadManifestSha256: sha256(Buffer.from(JSON.stringify(copied.map((packet: { size: unknown; data_hash: unknown }) => ({ size: packet.size, hash: packet.data_hash }))))),
        source: before, output: after });
    }
    (evidence as typeof evidence & { output: unknown }).output = { bytes: bytes.length, sha256: sha256(bytes), format: output.format, packetEvidence,
      identity: 'New repeated MP4 container and timeline; each occurrence preserves the selected original compressed packets.' };
  } catch (error) { failed = true; failure = error; }
  finally {
    try { await original?.close(); }
    catch (error) {
      failure = failed ? new AggregateError([failure, error], 'Movie input preparation and cleanup failed.') : error;
      failed = true;
    }
  }
  if (failed) throw failure;
  return evidence;
}
