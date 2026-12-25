import type { PluginActivationContext } from '@mediamanager/plugin-sdk/plugin-context';
import { createBookComicPlugin } from './book-comic-provider.js';
import { createBookEpubPlugin } from './book-epub-provider.js';
import { createBookOpfPlugin } from './book-opf-provider.js';

export function activate(context: PluginActivationContext) {
  context.onReady(async capabilities => {
    const { fileSystem, archives, metadataEnabled } = capabilities;
    if (!metadataEnabled || !fileSystem || !archives) return;
    const openArchive = archives.open.bind(archives), logger = context.logger;
    const comics = createBookComicPlugin({ openArchive, fileSystem, logger, culture: () => capabilities.configuration?.UICulture || 'en-US' });
    const epub = createBookEpubPlugin({ openArchive, logger });
    const opf = createBookOpfPlugin({ fileSystem, logger });
    // Equal-priority local readers use their declared order.
    await context.register('metadata', { id: context.id, name: 'Book metadata',
      providers: [...comics.providers, ...epub.providers, ...opf.providers] });
  });
}
