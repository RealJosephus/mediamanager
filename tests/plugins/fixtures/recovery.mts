import type { PluginAccountIdentity, PluginActivationContext, PluginPasswordResetAction } from '@mediamanager/plugin-sdk/plugin-context';

export interface Controls {
  accounts: PluginAccountIdentity[];
  result: PluginPasswordResetAction;
  pins: { Pin: string; ExpirationDate: string }[];
  reject?: boolean;
}

export async function activate(context: PluginActivationContext<Controls>) {
  const controls = context.options;
  await context.register('passwordReset', {
    key: 'main', name: 'Private directory',
    start(account, { signal }) {
      signal.throwIfAborted();
      controls.accounts.push(account);
      return controls.result;
    },
    async deliver(account, code, { signal }) {
      signal.throwIfAborted();
      if (account.Id !== controls.accounts.at(-1)?.Id || controls.reject) return false;
      controls.pins.push(code);
      return true;
    },
  });
  await context.register('passwordReset', {
    key: 'other', name: 'Unrelated',
    start() { throw new Error('Unselected recovery'); },
  });
}
