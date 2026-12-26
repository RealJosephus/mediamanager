import type { PluginAccountIdentity, PluginActivationContext } from '@mediamanager/plugin-sdk/plugin-context';

export interface Controls {
  accounts: PluginAccountIdentity[];
  valid: string;
  changes: number;
  unavailable: boolean;
  pause?: { started: PromiseWithResolvers<AbortSignal>; release: PromiseWithResolvers<void> };
}

export async function activate(context: PluginActivationContext<Controls>) {
  const controls = context.options;
  await context.register('authentication', {
    key: 'other', name: 'Unrelated',
    authenticate() { throw new Error('Unselected verification'); },
    changePassword() { throw new Error('Unselected change'); },
  });
  await context.register('authentication', {
    key: 'directory', name: 'Directory',
    async authenticate(account, password, { signal }) {
      controls.accounts.push(account);
      if (controls.unavailable) throw new Error('Private directory error ' + password);
      const pause = controls.pause;
      if (pause) {
        pause.started.resolve(signal);
        await Promise.race([pause.release.promise, new Promise(resolve => {
          if (signal.aborted) resolve(undefined);
          else signal.addEventListener('abort', resolve, { once: true });
        })]);
      }
      return password === controls.valid;
    },
    changePassword(account, password, { signal }) {
      signal.throwIfAborted();
      controls.changes++;
      if (controls.unavailable) throw new Error('Private directory error ' + password);
      if (password.length < 10 || account.Id !== controls.accounts.at(-1)?.Id) return false;
      controls.valid = password;
      return true;
    },
  });
}
