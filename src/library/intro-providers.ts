import { VIDEO_TYPES } from './records.js';
import type { DtoViewer } from './dto-contracts.js';
import type { NativeItemEntity } from './native-item-entity-contracts.js';

type Work<Result> = Result | PromiseLike<Result>;
type IntroUser = DtoViewer | null | undefined;
interface IntroReference { ItemId?: unknown; Path?: string | null }
interface ResolvedIntro { Id: string; Type: string }
export interface IntroProvider {
  getIntros(item: NativeItemEntity, options: { user: IntroUser; signal: AbortSignal }): Work<Iterable<IntroReference>>;
}
interface IntroProviderOptions {
  extensions?(): readonly IntroProvider[];
  getItem?(id: unknown): Work<NativeItemEntity | null | undefined>;
  resolvePath?(path: string): Work<ResolvedIntro | null | undefined>;
  logger?: { error?(reason: unknown, detail?: string): unknown };
}
const isIntroVideo = <Item extends ResolvedIntro>(item: Item | null | undefined): item is Item =>
  item != null && VIDEO_TYPES.has(item.Type);

/** Run intro providers concurrently while retaining their declared result order. */
export class IntroProviderManager {
  #controller = new AbortController();
  declare readonly extensions: NonNullable<IntroProviderOptions['extensions']>;
  declare readonly getItem: IntroProviderOptions['getItem'];
  declare readonly resolvePath: IntroProviderOptions['resolvePath'];
  declare readonly logger: NonNullable<IntroProviderOptions['logger']>;

  constructor({ extensions = () => [], getItem, resolvePath, logger = console }: IntroProviderOptions = {}) {
    Object.assign(this, { extensions, getItem, resolvePath, logger });
  }

  async getIntros(item: NativeItemEntity, user: IntroUser) {
    const batches = await Promise.all(this.extensions().map(async provider => {
      try { return await provider.getIntros(item, { user, signal: this.#controller.signal }); }
      catch (error) { this.logger.error?.(error, 'Error getting intros'); return []; }
    }));
    const result = [];
    for (const batch of batches) for (const info of batch) {
      const intro = await this.#resolve(info);
      if (intro) result.push(intro);
    }
    return result;
  }

  close() { this.#controller.abort(); }

  async #resolve(info: IntroReference) {
    let video: NativeItemEntity | null = null;
    if (info.ItemId != null) {
      const item = await this.getItem!(info.ItemId);
      video = isIntroVideo(item) ? item : null;
      if (!video) this.logger.error?.(`Unable to locate item with Id ${info.ItemId}.`);
    } else if (info.Path) {
      try {
        const resolved = await this.resolvePath!(info.Path);
        if (!isIntroVideo(resolved)) this.logger.error?.(`Intro resolver returned null for ${info.Path}.`);
        else {
          const saved = await this.getItem!(resolved.Id);
          if (isIntroVideo(saved)) video = saved;
        }
      } catch (error) { this.logger.error?.(error, `Error resolving path ${info.Path}.`); }
    } else this.logger.error?.('IntroProvider returned an IntroInfo with null Path and ItemId.');
    return video;
  }
}
