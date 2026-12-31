// Only the active document gains access. Following a link must not add
// a permanent grant for embedded frames, credentials, uploads or downloads.
export function canNavigate(ws, origin) {
  return ws.origins.has(origin) || (ws.freeNavigation === true &&
    /^https?:\/\//.test(origin) && URL.parse(origin)?.origin === origin);
}

const passiveResources = new Set(['stylesheet', 'image', 'font', 'media']);
const blocked = new WeakMap();

export function blockedRequests(page) {
  return [...(blocked.get(page)?.values() || [])];
}
export function rememberBlock(ws, origin, scope, resourceType, reason) {
  const key = scope + '\n' + origin;
  if (!ws.blockedOrigins.has(key) && ws.blockedOrigins.size === 32)
    ws.blockedOrigins.delete(ws.blockedOrigins.keys().next().value);
  ws.blockedOrigins.set(key, { origin, scope, resourceType, reason });
}
function record(page, origin, resourceType, reason) {
  if (!page) return;
  let entries = blocked.get(page);
  if (!entries) { entries = new Map(); blocked.set(page, entries); }
  const key = JSON.stringify([origin, resourceType, reason]);
  if (!entries.has(key) && entries.size === 16) entries.delete(entries.keys().next().value);
  entries.set(key, { origin, resourceType, reason });
}

export function recordBlocked(page, origin, resourceType, reason = 'origin_denied') {
  record(page, origin, String(resourceType || 'other').toLowerCase(), reason);
}
