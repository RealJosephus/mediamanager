import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { createWebServerFixture } from '../../web-fixture.ts';

type Server = Awaited<ReturnType<typeof createWebServerFixture>>;

async function install(server: Server, id: string, name: string, source: string) {
  const directory = await mkdtemp(path.join(tmpdir(), 'web-text-provider-'));
  try {
    await writeFile(path.join(directory, 'package.json'), JSON.stringify({
      name: '@example/' + id, version: '1.0.0', license: 'GPL-3.0-only', type: 'module',
      mediamanager: { id, name, entry: 'index.js' },
    }));
    await writeFile(path.join(directory, 'index.js'), source);
    assert.equal((await server.application.plugins.install(directory)).status, 'active');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function installCaptionSources(server: Server) {
  // Both independent packages use the same opaque ID. Selecting the second
  // row must send its download to the right extension.
  const editions = [
    { id: 'cinema-dialogue', name: 'Cinema Dialogue', label: 'Theatrical dialogue', order: 10, sdh: false, text: 'Good morning.' },
    { id: 'cinema-captions', name: 'Cinema Captions', label: 'Accessible captions', order: 20, sdh: true, text: '[Harbour bell]' },
  ];
  for (const edition of editions.toReversed()) {
    const text = '1\n00:00:00,000 --> 00:00:02,000\n' + edition.text + '\n';
    await install(server, edition.id, edition.name, `
const edition = ${JSON.stringify(edition)};
export async function activate(context) {
  await context.register('subtitle', {
    name: edition.name, order: edition.order, supportedMediaTypes: ['Movie'],
    search(request, { signal }) {
      signal.throwIfAborted();
      if (request.IsAutomated || request.TwoLetterISOLanguageName !== 'en') return [];
      return [{ id: 'master_track', Name: edition.label, ThreeLetterISOLanguageName: 'eng',
        Format: 'srt', HearingImpaired: edition.sdh, Forced: false, IsHashMatch: true }];
    },
    getSubtitles(id, { signal }) {
      signal.throwIfAborted();
      if (id !== 'master_track') throw Error('Unknown subtitle');
      return { bytes: Buffer.from(${JSON.stringify(text)}), format: 'srt', language: 'en', hearingImpaired: edition.sdh };
    },
  });
}`);
  }
}
