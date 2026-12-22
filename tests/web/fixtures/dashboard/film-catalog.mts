import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { createWebServerFixture } from '../../web-fixture.ts';

export async function installFilmCatalog(server: Awaited<ReturnType<typeof createWebServerFixture>>) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'web-film-provider-'));
  try {
    const name = 'web-film-catalog';
    await writeFile(path.join(directory, 'package.json'), JSON.stringify({
      name, version: '1.0.0', license: 'GPL-3.0-only', type: 'module',
      mediamanager: { id: name, name: 'Film Catalog', entry: 'index.js' },
    }));
    await writeFile(path.join(directory, 'index.js'), [
      'export async function activate(context) {',
      '  await context.register("metadata", { id: context.id, name: "Film Catalog", providers: [{',
      '    id: "film-catalog-movie", name: "Film Catalog", kind: "remote", itemTypes: ["Movie"],',
      '    async search(lookup, { signal }) {',
      '      signal.throwIfAborted();',
      '      if (lookup.Name !== "Chamber" || lookup.Year !== 2026) return [];',
      '      return ["Matinee", "Evening"].map((show, i) => ({ Name: show + " performance",',
      '        ProductionYear: 2026, ProviderIds: { Imdb: "tt000051" + i } }));',
      '    },',
      '    async getMetadata(lookup, { signal }) {',
      '      signal.throwIfAborted();',
      '      if (lookup.ProviderIds.Imdb !== "tt0000511") return { HasMetadata: false };',
      '      return { HasMetadata: true, Item: { Type: "Movie", Name: "Evening performance", ProductionYear: 2026,',
      '        ProviderIds: { Imdb: "tt0000511" }, Overview: "Recorded in a chamber hall." } };',
      '    },',
      '  }] });',
      '}',
    ].join('\n'));
    assert.equal((await server.application.plugins.install(directory)).status, 'active');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
