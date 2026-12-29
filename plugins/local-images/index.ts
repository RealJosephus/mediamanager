import type { PluginActivationContext, PluginLocalImageContext, PluginLocalImageEntry as ImageFile,
  PluginLocalImageProvider, PluginLocalImageSelection } from '@mediamanager/plugin-sdk/plugin-context';
import { ordinalIgnoreCaseKey } from '@mediamanager/plugin-sdk/storage/ordinal-comparer';

const extensions = ['.png', '.jpg', '.jpeg', '.webp', '.tbn', '.gif', '.svg'];
const same = (a: string, b: string) => ordinalIgnoreCaseKey(a) === ordinalIgnoreCaseKey(b);
const hasBytes = (size: ImageFile['size']) => size != null && (typeof size === 'string' ? Number(size) : size) > 0;
const isImage = (file: ImageFile) => file.kind === 'file' && extensions.some(ext => same(ext, file.extension));

async function discover(context: PluginLocalImageContext) {
  const { item } = context, images: PluginLocalImageSelection[] = [];
  const typeName = item.Type ?? '';
  const list = async (folder: Parameters<typeof context.list>[0], directories = true) =>
    (await context.list(folder)).filter(file => directories && file.kind === 'directory' || isImage(file))
      .sort((a, b) => extensions.indexOf(a.extension.toLowerCase()) - extensions.indexOf(b.extension.toLowerCase()));
  const add = (files: readonly ImageFile[], name: string, type: string) => {
    const file = files.find(file => file.kind === 'file' && hasBytes(file.size) && same(file.stem, name));
    if (file) images.push({ file, type });
    return Boolean(file);
  };
  const populate = async (files: readonly ImageFile[], parentSeries: boolean) => {
    if (parentSeries && item.Type === 'Season' && item.IndexNumber != null && context.hasSeriesFolder) {
      const seriesFiles = await list('series', false), prefix = (item.Name ?? '').replaceAll(' ', '').toLowerCase();
      const marker = item.IndexNumber === 0 ? '-specials' : item.IndexNumber < 0 ? '-' + String(-item.IndexNumber).padStart(2, '0') : String(item.IndexNumber).padStart(2, '0');
      for (const name of [prefix, ...(!same(prefix, marker) ? ['season' + marker] : [])]) for (const [suffix, type] of [['poster', 'Primary'], ['fanart', 'Backdrop'], ['banner', 'Banner'], ['landscape', 'Thumb']]) add(seriesFiles, `${name}-${suffix}`, type);
    }
    const fileName = item.stem, prefix = fileName + '-', mixed = item.IsInMixedFolder;
    const names = ['MusicAlbum', 'MusicArtist', 'PhotoAlbum'].includes(typeName) ? ['folder', 'poster', 'cover', 'jacket', 'default', 'albumart']
      : item.Type === 'Person' ? ['folder', 'poster'] : item.Type === 'Series' ? ['poster', 'folder', 'cover', 'default', 'show']
        : ['Movie', 'Video', 'MusicVideo', 'Trailer'].includes(typeName) ? ['poster', 'folder', 'cover', 'default', 'movie'] : ['poster', 'folder', 'cover', 'default'];
    if (!(fileName && add(files, fileName, 'Primary')) && !names.some(name => add(files, prefix + name, 'Primary')) && !mixed) names.some(name => add(files, name, 'Primary'));
    const pair = (name: string, type: string) => { const prefixed = add(files, prefix + name, type); return (!mixed && add(files, name, type)) || prefixed; };
    const ordinary = !['Episode', 'Audio', 'Person'].includes(typeName);
    if (ordinary) { if (!pair('logo', 'Logo')) pair('clearlogo', 'Logo'); pair('clearart', 'Art'); }
    if (item.Type === 'MusicAlbum') { if (!pair('cdart', 'Disc')) pair('disc', 'Disc'); }
    else if (['Movie', 'Video', 'MusicVideo', 'Trailer', 'Episode', 'BoxSet'].includes(typeName)) { if (!pair('disc', 'Disc') && !pair('cdart', 'Disc')) pair('discart', 'Disc'); }
    if (!ordinary) return;
    pair('banner', 'Banner'); if (!pair('landscape', 'Thumb')) pair('thumb', 'Thumb');
    if (fileName) { add(files, prefix + fileName + '-fanart', 'Backdrop'); if (!mixed) add(files, fileName + '-fanart', 'Backdrop'); }
    const backdrops = (first: string, numbered: string) => {
      for (const namePrefix of [prefix, ...(!mixed ? [''] : [])]) {
        add(files, namePrefix + first, 'Backdrop'); let missing = 0;
        for (let i = 1; i <= 20; i++) if (!add(files, namePrefix + numbered + i, 'Backdrop') && ++missing >= 3) break;
      }
    };
    for (const name of ['fanart', 'background', 'art']) backdrops(name, name + '-');
    const extra = files.find(file => file.kind === 'directory' && same(file.name, 'extrafanart'));
    if (extra) for (const file of await list(extra, false)) if (file.kind === 'file' && hasBytes(file.size)) images.push({ file, type: 'Backdrop' });
    backdrops('backdrop', 'backdrop');
  };
  if (item.SupportsLocalMetadata && item.Type === 'Episode') {
    // The episode provider retains enumeration order and accepts empty files.
    const addEpisode = (files: readonly ImageFile[]) => {
      for (const file of files) if (isImage(file) && (same(item.stem, file.stem) || same(item.stem + '-thumb', file.stem))) {
        images.push({ file, type: 'Primary' });
      }
    };
    const files = await context.list('parent');
    addEpisode(files);
    const metadata = files.find(file => file.kind === 'directory' && same(file.name, 'metadata'));
    if (metadata) addEpisode(await context.list(metadata));
  } else if (item.SupportsLocalMetadata && !['Audio', 'Photo'].includes(typeName)
      || item.Type === 'Season' && item.LocationType === 'Virtual' && context.hasSeriesFolder) {
    await populate(item.IsFileProtocol ? await list('media') : [], true);
  }
  if (context.hasInternalFolder && item.Type !== 'Photo' && (!context.saveLocalMetadataEnabled || item.Type === 'Audio'
      || !item.SupportsLocalMetadata || item.Type === 'PhotoAlbum')) {
    await populate(await list('internal', false), false);
  }
  return images;
}

export const localImageProvider: PluginLocalImageProvider = { discover };
export async function activate(context: PluginActivationContext) {
  await context.register('localImage', localImageProvider);
}
