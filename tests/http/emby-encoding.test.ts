import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { namedComponentHost } from '../core/fixtures/named-configuration-current/node-host.mts';
import { fixtureValue } from '../helpers/required-fixture.ts';

test('Emby Web encoding edits preserve current Jellyfin encoder settings through a cold HTTP read', async t => {
  const directory = path.join(validationOutputRoot(), 'emby-encoding-' + randomUUID());
  await mkdir(directory, { recursive: true });
  const errors: unknown[] = [];
  const mediaEncoder = { ready: false, capabilities: {
    encoders: ['libx264', 'libx265', 'h264_qsv', 'hevc_qsv', 'h264_nvenc'],
    filters: ['tonemapx', 'tonemap_opencl', 'scale_opencl'], hwaccels: ['opencl', 'qsv'],
    filterOptions: { TonemapOpenclBt2390: true, OverlayOpenclFrameSync: true },
  } };
  const open = async () => {
    const host = await namedComponentHost({ configurationDirectoryPath: directory, mediaEncoder, onError: error => errors.push(error) });
    await new Promise<void>((resolve, reject) => {
      host.server.once('error', reject);
      host.server.listen(0, '127.0.0.1', () => { host.server.off('error', reject); resolve(); });
    });
    return { host, origin: 'http://127.0.0.1:' + fixtureValue(host.server.address(), 'port') };
  };
  let instance: Awaited<ReturnType<typeof open>> | undefined;
  t.after(async () => { await instance?.host.close(); });
  instance = await open();
  const exchange = (client: string, value?: unknown, identity = 'admin', route = 'System/Configuration/encoding') =>
    fetch(instance!.origin + '/emby/' + route, {
      headers: { 'X-Identity': identity, 'X-Emby-Client': client, 'Content-Type': 'application/json' },
      ...(value === undefined ? {} : { method: 'POST', body: JSON.stringify(value) }),
    });
  const read = async (client: string) => {
    const response = await exchange(client);
    assert.equal(response.status, 200);
    return await response.json() as Record<string, unknown>;
  };
  const write = async (client: string, value: unknown, status = 204, identity?: string) => {
    const response = await exchange(client, value, identity);
    assert.equal(response.status, status, await response.text());
  };
  const native = 'Jellyfin Web', emby = 'Emby Web';
  const screen = async (name: string, value?: unknown, status = value === undefined ? 200 : 204, identity = 'admin') => {
    const response = await exchange(emby, value, identity, 'Encoding/' + name);
    const text = await response.text();
    assert.equal(response.status, status, name + ' ' + text);
    return status === 200 ? JSON.parse(text) : undefined;
  };
  const codec = 'CodecParameters?CodecId=V-E-libx264&ParameterContext=Playback';
  await screen('ToneMapOptions', undefined, 503);
  mediaEncoder.ready = true;
  assert.equal((await exchange(native, undefined, 'regular')).status, 200);
  assert.equal((await exchange(emby, undefined, 'regular')).status, 403);
  assert.equal((await exchange(emby, undefined, 'anonymous')).status, 401);
  for (const name of ['ToneMapOptions', 'FullToneMapOptions', 'CodecInformation/Video', 'CodecConfiguration/Defaults', codec]) {
    await screen(name, undefined, 401, 'anonymous');
    await screen(name, undefined, 403, 'regular');
  }
  for (const name of ['FullToneMapOptions', codec]) {
    await screen(name, {}, 401, 'anonymous');
    await screen(name, {}, 403, 'regular');
  }
  await screen('HardwareAccelerations', undefined, 404);
  await screen(codec.replace('libx264', 'h264_nvenc'), undefined, 404);
  await screen(codec.replace('Playback', 'Other'), undefined, 400);
  assert.deepEqual(await screen('CodecConfiguration/Defaults'), []);
  await screen('FullToneMapOptions', { EnableHardwareToneMapping: true }, 400);
  const original = { ...await read(native), HardwareAccelerationType: 'qsv', HardwareDecodingCodecs: ['hevc', 'h264'],
    AllowHevcEncoding: true, H264Crf: 18, DownMixAudioBoost: 2, EnableThrottling: true };
  await write(native, original);
  const form = await read(emby);
  assert.equal(form.HardwareAccelerationMode, 1);
  assert.equal(form.EnableHevcEncoding, true);
  assert.equal(form.EnableThrottling, true);
  assert.equal(form.H264Crf, 18);
  const codecs = await screen('CodecInformation/Video') as Array<{ Id: string; SupportsParameters: boolean }>;
  assert.deepEqual(codecs.map(row => row.Id), ['V-E-libx264', 'V-E-h264_qsv', 'V-E-libx265', 'V-E-hevc_qsv']);
  assert.deepEqual(codecs.filter(row => row.SupportsParameters).map(row => row.Id), ['V-E-libx264', 'V-E-libx265']);
  const choices = await screen('CodecConfiguration/Defaults') as Array<{ CodecId: string; IsEnabled: boolean }>;
  assert.deepEqual(choices, form.CodecConfigurations);
  assert.deepEqual(choices.map(row => row.CodecId), ['V-E-h264_qsv', 'V-E-hevc_qsv']);
  await write(emby, { HardwareAccelerationMode: 2, CodecConfigurations: choices.map((row, i) => ({ ...row, IsEnabled: !i })) }, 400);
  await write(emby, { HardwareAccelerationMode: 2, CodecConfigurations: choices.map(row => ({ ...row, IsEnabled: false })) });
  assert.deepEqual(await read(native), { ...original, EnableHardwareEncoding: false });
  const current = { ...original, H264Crf: 20 };
  await write(native, current);
  const submitted = { ...form, DownMixAudioBoost: '1.5', HardwareAccelerationType: null,
    CodecConfigurations: [], EnableOnTheFlyAttachmentExtraction: true, TranscodingMaxWidth: '0',
    EnableHevcEncoding: false, EnableThrottling: false };
  await write(emby, submitted, 403, 'regular');
  await write(emby, submitted, 401, 'anonymous');
  await write(emby, submitted);
  const expected = { ...current, DownMixAudioBoost: 1.5, AllowHevcEncoding: false, EnableThrottling: false };
  assert.deepEqual(await read(native), expected);
  const bytes = await readFile(path.join(directory, 'encoding.xml'));
  for (const change of [{ DownMixAudioBoost: 'NaN' }, { DownMixAudioBoost: '3.2' }, { TranscodingTempPath: [] }, { HardwareAccelerationMode: 2 },
    { EnableOnTheFlyAttachmentExtraction: false }, { TranscodingMaxWidth: '1920' }]) {
    await write(emby, { ...submitted, EnableThrottling: true, ...change }, 400);
    assert.deepEqual(await read(native), expected);
    assert.deepEqual(await readFile(path.join(directory, 'encoding.xml')), bytes);
  }
  const preset = await screen(codec);
  assert.equal(preset.Object.ConstantRateFactor, 20);
  assert.equal(preset.DefaultObject.ConstantRateFactor, 23);
  assert.ok(preset.Object.SupportedPresets.includes('slow'));
  for (const invalid of [{ ConstantRateFactor: 52 }, { Preset: 'false' }, { ThreadCount: -1 }]) {
    await screen(codec, { ...preset.Object, ...invalid }, 400);
  }
  const tone = await screen('FullToneMapOptions');
  assert.deepEqual(tone.Object, await screen('ToneMapOptions'));
  assert.equal(tone.Object.OptionsVisibility.IsAnyHardwareToneMappingAvailable, true);
  assert.equal(tone.Object.EnableSoftwareToneMapping, true);
  assert.equal(tone.EditorRoot.EditorItems[0].IsReadOnly, true);
  await screen('FullToneMapOptions', { EnableSoftwareToneMapping: false }, 400);
  await screen('FullToneMapOptions', { SoftwareToneMapOptions: { SoftwareToneMapAlgorithm: 'invalid' } }, 400);
  assert.deepEqual(await readFile(path.join(directory, 'encoding.xml')), bytes);
  const mapped = { SoftwareToneMapAlgorithm: 'Hable', TonemapParameter: 0.5, DesaturationStrength: 1.25 };
  await Promise.all([
    screen(codec, { ...preset.Object, ConstantRateFactor: 21, ThreadCount: 6, Preset: 'slow' }),
    screen('FullToneMapOptions', { ...tone.Object, EnableHardwareToneMapping: true, SoftwareToneMapOptions: mapped }),
  ]);
  const edited = { ...expected, H264Crf: 21, EncodingThreadCount: 6, EncoderPreset: 'slow', EnableTonemapping: true,
    TonemappingAlgorithm: 'hable', TonemappingParam: 0.5, TonemappingDesat: 1.25 };
  assert.deepEqual(await read(native), edited);
  await instance.host.close();
  instance = undefined;
  instance = await open();
  assert.deepEqual(await read(native), edited);
  assert.deepEqual((await screen('ToneMapOptions')).SoftwareToneMapOptions, mapped);
  assert.equal((await screen(codec)).Object.ConstantRateFactor, 21);
  assert.equal((await screen(codec.replace('264', '265'))).Object.Preset, 'slow');
  assert.equal((await read(emby)).EnableHevcEncoding, false);
  await write(emby, { HardwareAccelerationMode: 0 });
  assert.deepEqual(await read(native), { ...edited, HardwareAccelerationType: 'none' });
  await write(emby, { HardwareAccelerationMode: 1 }, 400);
  await write(native, { DownMixAudioBoost: 1 });
  const reset = await read(native);
  assert.equal(reset.H264Crf, 23);
  assert.equal(reset.DownMixAudioBoost, 1);
  assert.equal(Object.hasOwn(reset, 'EnableHevcEncoding'), false);
  assert.deepEqual(errors, []);
});
