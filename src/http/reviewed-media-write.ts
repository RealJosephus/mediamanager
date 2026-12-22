import { httpError } from './binding.js';
import { configurationCheck } from './configuration-revision.js';
import type { RouteAuthentication, RouteContext } from './route-contracts.js';

export interface MediaRevisionEditor {
  getSnapshot?(id: string, options: { user?: RouteAuthentication['User'] }): Promise<{ revision: unknown }>;
  commitReviewedEdit?(id: string, options: { user?: RouteAuthentication['User'] }, verify: (revision: unknown) => void,
    commit: () => Promise<void>): Promise<void>;
}

/** Check before remote I/O and again under the writer lock. The editor uses
 * the same scope for the item and its persisted external stream descriptors. */
export function reviewedMediaWrite(editor: MediaRevisionEditor | undefined, context: RouteContext, id: string | undefined) {
  if (!id || context.embyClient || context.request?.headers['if-match'] === undefined) return;
  const verify = configurationCheck(context.request, 'metadata/' + id, state => state);
  if (!verify) return;
  const options = { user: context.auth.User };
  return {
    async check() {
      if (!editor?.getSnapshot) throw httpError(503, 'Media revision checks are unavailable.');
      verify((await editor.getSnapshot(id, options)).revision);
    },
    async commit(write: () => Promise<void>) {
      if (!editor?.commitReviewedEdit) throw httpError(503, 'Media revision checks are unavailable.');
      await editor.commitReviewedEdit(id, options, verify, write);
    },
  };
}
