import fs, { type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { TunerStreamRequest } from '../../../../src/plugins/tuner-provider-types.js';

export type ResourcePhase = 'iterator' | 'prepared' | 'body' | 'lease';
export type ResourceOutcome = { failed: false } | { failed: true; reason: unknown };

export interface ResourceControls {
  primaryFailed?: boolean;
  primary?: unknown;
  hasThrow?: boolean;
  invalidSource?: boolean;
}

export interface ResourceState extends ResourceControls {
  id: string;
  files: { filename: string; handle: FileHandle }[];
  read: PromiseWithResolvers<Buffer>;
  advance: PromiseWithResolvers<void>;
  release: PromiseWithResolvers<void>;
  entered: Record<ResourcePhase, PromiseWithResolvers<void>>;
  cleanup: Record<ResourcePhase, ResourceOutcome>;
}

export interface ResourcePrepared {
  apply(): Promise<{ applied: boolean; name: string; stack: string }>;
  close(): Promise<void>;
}

interface ActivationContext {
  id: string;
  dataPath: string;
  options: { current: ResourceState };
  register(kind: 'metadata' | 'similar' | 'tuner', extension: object): Promise<unknown>;
}

export async function activate(context: ActivationContext) {
  const bytes = Buffer.from('Controlled plugin resource bytes.\n');
  const applied = Buffer.from('Applied metadata.\n');
  async function openFile(current: ResourceState, phase: ResourcePhase) {
    const filename = path.join(context.dataPath, current.id + '-' + phase + '.bin');
    const handle = await fs.open(filename, 'wx+');
    await handle.writeFile(bytes);
    current.files.push({ filename, handle });
    let position = 0;
    return {
      handle,
      async read() {
        const buffer = Buffer.alloc(1024);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
        position += bytesRead;
        return buffer.subarray(0, bytesRead);
      },
      async close() {
        current.entered[phase].resolve();
        await current.release.promise;
        await handle.close();
        const outcome = current.cleanup[phase];
        if (outcome.failed) throw outcome.reason;
      },
    };
  }
  function iterator(current: ResourceState, opened: ReturnType<typeof openFile>) {
    const value: AsyncIterator<Buffer, unknown, unknown> = {
      async next() {
        const bytes = await (await opened).read();
        current.read.resolve(bytes);
        await current.advance.promise;
        if (current.primaryFailed) throw current.primary;
        return bytes.length ? { done: false, value: bytes } : { done: true, value: undefined };
      },
      async return(value?: unknown) { await (await opened).close(); return { done: true, value }; },
    };
    if (current.hasThrow) value.throw = async (cause: unknown) => {
      current.read.resolve(await (await opened).read());
      await current.advance.promise;
      throw cause;
    };
    return value;
  }
  await context.register('similar', {
    name: 'Controlled resource references', kind: 'remote', itemTypes: ['Movie'],
    getReferences() {
      const current = context.options.current;
      const opened = openFile(current, 'iterator');
      return { [Symbol.asyncIterator]: () => iterator(current, opened) };
    },
  });
  await context.register('metadata', { id: context.id, name: 'Controlled resource saver', providers: [{
    id: 'resource-saver', name: 'Controlled resource saver', kind: 'saver', itemTypes: ['Movie'],
    async prepareSave() {
      const current = context.options.current, file = await openFile(current, 'prepared');
      return {
        async apply() {
          current.read.resolve(await file.read());
          await current.advance.promise;
          await file.handle.write(applied, 0, applied.length, bytes.length);
          if (current.primaryFailed) throw current.primary;
          return { applied: true, name: 'business-result', stack: 'business-result-stack' };
        },
        close: () => file.close(),
      };
    },
  }] });
  await context.register('tuner', {
    type: 'controlled-resource-tuner', name: 'Controlled original input',
    getChannels() { return []; }, discoverDevices() { return []; },
    getChannelStreamMediaSources() { return []; },
    async getChannelStream(_channel: string, _stream: string | null, _current: unknown[], { source }: TunerStreamRequest & { source: object }) {
      const current = context.options.current;
      const [body, lease] = await Promise.all([openFile(current, 'body'), openFile(current, 'lease')]);
      return {
        ...source, ...(current.invalidSource ? { profile: 'heavy' } : {}), tunerHostId: 'controlled-host',
        stream: { [Symbol.asyncIterator]: () => iterator(current, Promise.resolve(body)) },
        close: () => lease.close(),
      };
    },
  });
}
