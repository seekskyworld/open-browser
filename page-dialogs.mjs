import { canNavigate } from './network-policy.mjs';
import { pageControl } from './page-control.mjs';
function fail(code) { throw Object.assign(new Error(code), {code}); }

export function discardDialog(tab) {
  const pending = tab.dialog;
  tab.dialog = null;
  if (pending) void pending.dialog.dismiss().catch(() => {});
}

export async function respondDialog(ws,tab,params,desktop) {
  if (pageControl(ws, tab).generation !== params.controlGeneration) fail('stale_control');
  if (desktop ? !['human','transferring'].includes(pageControl(ws, tab).mode) : pageControl(ws, tab).mode !== 'agent')
    fail(desktop ? 'take_control_first' : 'workspace_under_user_control');
  const pending = tab.dialog;
  if (!pending || pending.info.dialogId !== params.dialogId) fail('dialog_not_found');
  if (pending.info.documentId !== tab.documentId || !canNavigate(ws, pending.info.origin) ||
      pending.info.origin !== URL.parse(tab.page.url())?.origin) fail('stale_document');
  if (typeof params.accept !== 'boolean' || (params.text !== undefined &&
      (!params.accept || pending.info.type !== 'prompt' || typeof params.text !== 'string' || params.text.length > 2048)))
    fail('invalid_params');
  tab.dialog = null; // Claim before the first await so concurrent replies cannot both reach the site.
  try {
    if (params.accept) await pending.dialog.accept(params.text);
    else await pending.dialog.dismiss();
  } catch { fail('inspect_before_retry'); }
  return {dialogId:params.dialogId, accepted:params.accept};
}
