// A page can only ask for a URL. The host decides ownership, origin and generation
// before a background target exists. Chromium's document sandbox keeps its native
// popup capability disabled, including for frames and unregistered pages.
export async function installPopupBridge() {
  throw Object.assign(new Error('Native CDP popup bridge is required'), {code: 'native_popup_required'});
}
