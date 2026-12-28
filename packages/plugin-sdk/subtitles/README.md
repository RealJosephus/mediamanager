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

- `name` is a non-empty display name used for library fetcher order, disable lists and native download IDs. Active subtitle providers must have distinct names after invariant lowercasing. The host captures the name, order and media types at registration.
- `supportedMediaTypes`: subset of `['Movie', 'Episode']`.
- `order` (optional): 32-bit signed integer fallback sort key when not listed in `SubtitleFetcherOrder`.
- `search(request, { signal })` receives a `SubtitleSearchRequest` and returns an array of `SubtitleSearchResult` entries. Give each result a non-empty `id` unique within that response. Independent providers can use the same result ID.
- `getSubtitles(id, { signal })`: returns a `SubtitleResponse` with owned `bytes` (`Uint8Array`), `format`, `language`, and optional `forced` / `hearingImpaired` flags.
- Respect `options.signal` for cancellation; the host aborts admitted work when a request cancels or when the plugin is disabled or unloaded.

Manual searches query all active providers that support the media type. They run concurrently and return each provider's results in provider order, even if a later provider finishes first. Each provider receives its own request and provider IDs. A failure from one provider leaves the other results available.

Automatic downloads run during default and full video probes and the missing subtitles task. They apply the library's disabled providers and fetcher order, search sequentially and use the first match for each requested language. Check `request.IsAutomated` to distinguish these calls. A probe checks the current edition's audio and subtitle streams before requesting a language. The scheduled task also considers other editions when selecting videos.
