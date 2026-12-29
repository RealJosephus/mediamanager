import type { PluginActivationContext, PluginLocalImageContext, PluginLocalImageEntry } from '@mediamanager/plugin-sdk/plugin-context';

export interface ImageControls {
  opened: PromiseWithResolvers<AbortSignal>;
  release: PromiseWithResolvers<void>;
  last?: PluginLocalImageContext;
  entry?: PluginLocalImageEntry;
}

export async function activate(context: PluginActivationContext<ImageControls>) {
  const controls = context.options;
  await context.register('localImage', {
    priority: -1,
    async discover(view) {
      controls.last = view;
      const entries = await view.list('media');
      if (entries.some(file => file.name === 'story.mkv' || file.name === 'story.nfo')) throw new Error('Unrelated file exposed.');
      const art = entries.find(file => file.name === 'custom')!;
      const files = await view.list(art);
      const file = files.find(child => child.name === 'front.jpg')!;
      switch (view.item.Name) {
        case 'Invented': return [{ file: { ...file }, type: 'Primary' }];
        case 'Reused': return [{ file: controls.entry!, type: 'Primary' }];
        case 'Directory': return [{ file: art, type: 'Primary' }];
        case 'Unknown': return [{ file, type: 'Unknown' }];
        case 'Chapter': return [{ file, type: 'Chapter' }];
        case 'Nested': await view.list(files.find(child => child.name === 'nested')!); break;
        case 'Pending': controls.opened.resolve(view.signal); await controls.release.promise; break;
      }
      controls.entry = file;
      return [{ file, type: 'Primary' }];
    },
  });
}
