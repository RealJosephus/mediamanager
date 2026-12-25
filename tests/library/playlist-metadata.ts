import { createLocalXmlPlugin } from '../../plugins/local-xml/index.js';
import { MetadataRegistry } from '../../src/metadata/registry.js';
import { memberLinks } from '../../src/plugins/member-links.js';
import type { PostgresLinkedChildrenStore } from '../../src/library/postgres-linked-children.js';
import { testFileSystem } from '../storage/plugin-files.ts';

/** Use the same saver contract as an admitted package in the isolated service fixtures. */
export function playlistMetadata(links: PostgresLinkedChildrenStore) {
  const registry = new MetadataRegistry();
  registry.register(createLocalXmlPlugin({ fileSystem: testFileSystem, linkedChildren: memberLinks(links) }));
  return registry;
}
