import type { PluginActivationContext, PluginRecordingMetadata } from '@mediamanager/plugin-sdk/plugin-context';

export interface RecordingControls {
  opened: PromiseWithResolvers<AbortSignal>;
  release: PromiseWithResolvers<void>;
  seen: PluginRecordingMetadata[];
}

export async function activate(context: PluginActivationContext<RecordingControls>) {
  const { opened, release, seen } = context.options;
  await context.register('recordingNfo', {
    priority: -1,
    async render(input, { signal }) {
      seen.push(input);
      if (input.timer.Name === 'Decline') return;
      if (input.timer.Name === 'Pending') {
        opened.resolve(signal);
        await release.promise;
      }
      if (input.timer.Name === 'Unexpected') return { recording: '<movie/>', series: '<tvshow/>' };
      if (input.timer.Name === 'Unsafe') return { recording: '<!DOCTYPE movie><movie/>' };
      if (input.timer.Name === 'Oversized') return { recording: '<movie>' + '\u754c'.repeat(1500000) + '</movie>' };
      if (input.timer.Name === 'Invalid') return { recording: '<movie/>', series: '<tvshow/>' };
      if (input.series) return { recording: '<episodedetails><title>Guest</title></episodedetails>', series: '<tvshow/>' };
      return { recording: '<movie><title>Guest</title></movie>' };
    },
  });
}
