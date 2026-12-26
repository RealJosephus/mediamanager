import { mediaSegmentProviderId } from '../core/identity.js';
import type { SegmentProvider } from '../tasks/provider-tasks.js';

function providerKey(name: string) {
  if (typeof name !== 'string' || !name.trim()) throw new TypeError('A media segment provider requires a name.');
  return mediaSegmentProviderId(name);
}

/** Capture properties once. An installed plugin can reuse and mutate its source object. */
export function segmentProvider(source: SegmentProvider): SegmentProvider & Record<PropertyKey, unknown> {
  const { name, readOnly, extractMissing } = source;
  if (readOnly !== undefined && readOnly !== true) throw new TypeError('Invalid media segment reader.');
  if (extractMissing !== undefined && typeof extractMissing !== 'function') throw new TypeError('A media segment extractor must be callable.');
  if (readOnly && extractMissing) throw new TypeError('A read-only media segment provider cannot extract segments.');
  return Object.freeze({ name, ...(readOnly && { readOnly: true as const }),
    ...(extractMissing && { extractMissing: (operation: Parameters<NonNullable<SegmentProvider['extractMissing']>>[0]) =>
      Reflect.apply(extractMissing, source, [operation]) }) });
}

/** One registry per host, with a separate publication grant per activation. */
export class SegmentProviderRegistry {
  #claimed: Set<string>;

  constructor(reserved: readonly string[] = []) {
    this.#claimed = new Set(reserved.map(providerKey));
  }

  activation() {
    const claimed = this.#claimed;
    const own = new Set<string>(), writers = new Set<string>();
    return {
      visible(name: string) {
        const key = providerKey(name);
        return own.has(key) || !claimed.has(key);
      },
      assertWriter(name: string) {
        if (!writers.has(name)) throw new TypeError('Publishing requires a writable media segment provider registered by this plugin.');
      },
      reserve({ name, readOnly }: SegmentProvider) {
        const key = providerKey(name);
        if (claimed.has(key)) throw new TypeError('The media segment provider name is already in use.');
        claimed.add(key);
        own.add(key);
        let held = true;
        return {
          publish() { if (held && !readOnly) writers.add(name); },
          release() {
            if (!held) return;
            held = false;
            writers.delete(name);
            own.delete(key);
            claimed.delete(key);
          },
        };
      },
    };
  }
}

export type SegmentProviderActivation = ReturnType<SegmentProviderRegistry['activation']>;
