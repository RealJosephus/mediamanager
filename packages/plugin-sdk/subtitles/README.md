# Subtitle providers

Subtitle plugins register a `subtitle` extension during `activate(context)`:

```ts
import type { SubtitleExtension } from '@mediamanager/plugin-sdk/subtitles/contract';

export async function activate(context) {
  const provider: SubtitleExtension = {
    name: 'Example Subtitles',
    supportedMediaTypes: ['Movie', 'Episode'],
    async search(request, { signal }) {
      return [];
    },
    async getSubtitles(id, { signal }) {
      return { bytes: new Uint8Array(), format: 'srt', language: 'en' };
    },
  };
  await context.register('subtitle', provider);
}
```

## Contract

- `name`: non-empty provider display name used for library fetcher order and disable lists.
- `supportedMediaTypes`: subset of `['Movie', 'Episode']`.
- `order` (optional): 32-bit signed integer fallback sort key when not listed in `SubtitleFetcherOrder`.
- `search(request, { signal })`: receives a `SubtitleSearchRequest` and returns an array of `SubtitleSearchResult` entries, each with a non-empty `id`.
- `getSubtitles(id, { signal })`: returns a `SubtitleResponse` with owned `bytes` (`Uint8Array`), `format`, `language`, and optional `forced` / `hearingImpaired` flags.
- Respect `options.signal` for cancellation; the host aborts admitted work when a request cancels or when the plugin is disabled or unloaded.
