import { namedConfigurationCodec } from '@mediamanager/plugin-sdk/configuration';
import type { VirtualFileSystem } from '../../../../src/storage/vfs.js';

interface ActivationContext {
  id: string;
  options: { vfs: Pick<VirtualFileSystem, 'openRead'>; pause(): PromiseLike<void> };
  getConfiguration(): { ReleaseDateFormat?: string | null };
  register(kind: 'metadata', extension: object): Promise<unknown>;
}

const codec = namedConfigurationCodec('xbmcmetadata');
export const validateConfiguration = (value: unknown) => codec.validate(value);

export async function activate(context: ActivationContext) {
  await context.register('metadata', { id: context.id, name: 'Named fixture', providers: [{
    id: 'named-reader', name: 'Named fixture', kind: 'local', itemTypes: ['Movie'],
    async getMetadata(item: Record<string, unknown>, { signal }: { signal: AbortSignal }) {
      const handle = await context.options.vfs.openRead('/state/original.nfo', { signal });
      try {
        const chunks: Buffer[] = [];
        for await (const bytes of handle.stream) {
          await context.options.pause();
          signal.throwIfAborted();
          chunks.push(Buffer.from(bytes));
        }
        return { HasMetadata: true,
          Item: { ...item, Name: context.getConfiguration().ReleaseDateFormat, Overview: Buffer.concat(chunks).toString() }, People: [] };
      } finally { await handle.close(); }
    },
  }] });
  return { get configuration() { return context.getConfiguration(); }, fields: codec.fields };
}
