import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { createWebServerFixture } from '../../web-fixture.ts';

export const titleAlias = (name: string) => 'cinnabar' + Buffer.from(name).toString('hex');

// The package has no fixture IDs, account information or database access.
// Its only knowledge of the library comes from the public observer contract.
export async function installTitleIndex(server: Awaited<ReturnType<typeof createWebServerFixture>>) {
  const directory = await mkdtemp(path.join(tmpdir(), 'web-title-index-'));
  try {
    const name = 'alternate-title-index';
    await writeFile(path.join(directory, 'package.json'), JSON.stringify({
      name, version: '1.0.0', license: 'GPL-3.0-only', type: 'module',
      mediamanager: { id: name, name: 'Alternate titles', entry: 'index.js' },
    }));
    await writeFile(path.join(directory, 'index.js'), `
      export async function activate(context) {
        let titles = new Map();
        await context.register('libraryObserver', {
          async onLibraryChanged(event, { read, signal }) {
            const next = new Map();
            const add = rows => {
              for (const item of rows) if (item.name) next.set(item.id, 'cinnabar' + Buffer.from(item.name).toString('hex'));
            };
            const types = ['Movie'];
            if (event.kind === 'reset') {
              let afterId;
              do {
                const page = await read({ types, limit: 1, afterId });
                add(page.items);
                afterId = page.nextAfterId;
              } while (afterId);
              signal.throwIfAborted();
              titles = next;
            } else {
              const ids = [...new Set(event.changes.map(change => change.itemId))];
              add((await read({ types, ids })).items);
              signal.throwIfAborted();
              for (const id of ids) titles.delete(id);
              for (const [id, key] of next) titles.set(id, key);
            }
          }
        });
        await context.register('search', {
          name: 'Alternate titles',
          canSearch: query => query.searchTerm.startsWith('cinnabar'),
          *search(query) {
            for (const [ItemId, key] of titles) if (query.searchTerm === key) yield { ItemId, Score: 0.875 };
          }
        });
      }
    `);
    assert.equal((await server.application.plugins.install(directory)).status, 'active');
  } finally { await rm(directory, { recursive: true, force: true }); }

  return async (title: string, id: string, present = true) => {
    const alias = titleAlias(title);
    const url = '/Items?' + new URLSearchParams({
      UserId: server.userId, Recursive: 'true', SearchTerm: alias, IncludeItemTypes: 'Movie',
    });
    const deadline = Date.now() + 10000;
    let ids: string[];
    do {
      const result = await server.administratorRequest(url);
      assert.equal(result.status, 200);
      ids = (await result.json()).Items.map((row: { Id: string }) => row.Id);
      if (ids.includes(id) === present) break;
      await delay(50);
    } while (Date.now() < deadline);
    assert.deepEqual(ids, present ? [id] : []);
    return alias;
  };
}
