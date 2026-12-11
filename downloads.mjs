import { randomUUID } from 'node:crypto';
import { chmod, copyFile, mkdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { stateDir } from './paths.mjs';

function fail(code) { throw Object.assign(new Error(code), {code}); }

function safeName(value) {
  const leaf = value.split(/[\\/]/).at(-1).replace(/[<>:"|?*\p{Cc}\p{Bidi_Control}]/gu,'_').replace(/^[. ]+|[. ]+$/g,'');
  if (!leaf || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(leaf)) return 'download';
  let name = '';
  for (const char of leaf) {
    if (Buffer.byteLength(name + char) > 180) break;
    name += char;
  }
  return name;
}

const mimeByExtension = Object.freeze({
  '.pdf': 'application/pdf', '.json': 'application/json', '.csv': 'text/csv',
  '.txt': 'text/plain', '.html': 'text/html', '.htm': 'text/html',
  '.xml': 'application/xml', '.zip': 'application/zip', '.gz': 'application/gzip',
});
function mimeTypeFor(filename) {
  return mimeByExtension[path.extname(filename).toLowerCase()] || 'application/octet-stream';
}

async function discard(artifact) {
  await artifact.cancel().catch(() => {});
  // Chromium removes incomplete files on cancellation. Completed artifacts
  // are retained only through the explicit delivery path below.
  if (!await artifact.failure()) await artifact.delete();
}

async function removeNativeFile(filePath) {
  if (!filePath) return;
  const pathName = String(filePath);
  const candidates = new Set([pathName, pathName + '.crdownload']);
  if (pathName.endsWith('.crdownload')) candidates.add(pathName.slice(0, -'.crdownload'.length));
  await Promise.all([...candidates].map(candidate => rm(candidate, {force:true}).catch(() => {})));
}

export class WorkspaceDownloads {
  constructor(ws, outputs, { onRejected } = {}) {
    this.workspace = ws;
    this.entries = new Map();
    this.rejectedNativeIds = new Set();
    this.rejectedNativeFiles = new Set();
    this.closed = false;
    this.outputs = outputs;
    this.onRejected = onRejected;
    if (!this.outputs) throw new Error('output_store_required');
  }

  receive(pageId, artifact) {
    const ws = this.workspace;
    const url = URL.parse(artifact.url());
    const closedOrFull = this.closed || ws.finishing || ws.mode === 'closed' || this.entries.size >= 128;
    const allowedOrigin = url && ['http:','https:','blob:'].includes(url.protocol) && ws.origins.has(url.origin);
    if (closedOrFull || !allowedOrigin) {
      void discard(artifact).catch(() => {});
      if (!closedOrFull) {
        this.onRejected?.({
          pageId,
          resourceId: randomUUID(),
          origin: url && ['http:','https:','blob:'].includes(url.protocol) ? url.origin : 'null',
          reason: 'origin_denied',
          filename: safeName(artifact.suggestedFilename?.() || 'download'),
        });
      }
      return;
    }
    // Keep the browser download handle for every cancel/save/delete, including
    // equal filenames.
    const downloadId = randomUUID();
    const filename = safeName(artifact.suggestedFilename());
    const info = { downloadId, workspaceId:ws.id, pageId, filename, mimeType:mimeTypeFor(filename), state:'receiving' };
    const entry = { info, artifact };
    this.entries.set(downloadId, entry);
    entry.settled = artifact.failure().then(async failure => {
      if (info.state === 'receiving') {
        info.state = failure ? 'failed' : 'ready';
        if (failure) info.error = 'download_failed';
        if (!failure) info.bytes = await artifact.path().then(file => stat(file).then(result => result.size)).catch(() => undefined);
      }
    }, () => { if (info.state === 'receiving') info.state = 'failed'; });
    return downloadId;
  }

  receiveNative(pageId, item) {
    const ws = this.workspace;
    const url = URL.parse(item?.url);
    const closedOrFull = this.closed || ws.finishing || ws.mode === 'closed' || !item || this.entries.size >= 128;
    const allowedOrigin = url && ['http:','https:','blob:'].includes(url.protocol) && ws.origins.has(url.origin);
    if (closedOrFull || !allowedOrigin) {
      const nativeId = item ? String(item.id || item.guid || '') : '';
      if (nativeId) {
        if (this.rejectedNativeIds.size >= 128) this.rejectedNativeIds.delete(this.rejectedNativeIds.values().next().value);
        this.rejectedNativeIds.add(nativeId);
      }
      // Cancel and remove rejected native downloads immediately so disallowed
      // attachments cannot remain staged in the workspace download directory.
      void Promise.resolve(item?.cancel?.()).catch(() => {});
      if (item?.filePath) {
        if (this.rejectedNativeFiles.size >= 128) this.rejectedNativeFiles.delete(this.rejectedNativeFiles.values().next().value);
        this.rejectedNativeFiles.add(item.filePath);
        void removeNativeFile(item.filePath);
      }
      if (!closedOrFull && item) {
        this.onRejected?.({
          pageId,
          resourceId: nativeId || randomUUID(),
          origin: url && ['http:','https:','blob:'].includes(url.protocol) ? url.origin : 'null',
          reason: 'origin_denied',
          filename: safeName(item.suggestedFilename || 'download'),
        });
      }
      return;
    }
    const downloadId = randomUUID();
    const filename = safeName(item.suggestedFilename || 'download');
    const info = { downloadId, workspaceId:ws.id, pageId, filename, mimeType:mimeTypeFor(filename), state:'receiving' };
    const entry = { info, native:true, nativeItem:{...item, ...(item.cancel ? {cancel:item.cancel} : {})}, nativeId:String(item.id || item.guid || downloadId) };
    this.entries.set(downloadId, entry);
    this.nativeById ??= new Map();
    this.nativeById.set(entry.nativeId, entry);
    this.updateNative(entry.nativeId, item);
    return downloadId;
  }

  updateNative(nativeId, item = {}) {
    const id = String(nativeId);
    if (this.rejectedNativeIds.has(id)) {
      if (item?.filePath) {
        if (this.rejectedNativeFiles.size >= 128) this.rejectedNativeFiles.delete(this.rejectedNativeFiles.values().next().value);
        this.rejectedNativeFiles.add(item.filePath);
        void removeNativeFile(item.filePath);
      }
      const state = String(item?.state || '');
      if (['completed', 'canceled', 'cancelled', 'interrupted'].includes(state))
        this.rejectedNativeIds.delete(id);
      return;
    }
    const entry = this.nativeById?.get(id);
    if (!entry || entry.info.state === 'cancelled' || entry.info.state === 'kept') return;
    Object.assign(entry.nativeItem, item);
    const state = String(item.state || entry.nativeItem.state || 'receiving');
    if (state === 'completed') {
      entry.info.state = 'ready';
      entry.nativeItem.filePath ||= item.filePath;
      void stat(entry.nativeItem.filePath).then(result => { entry.info.bytes = result.size; }).catch(() => {});
    } else if (state === 'canceled' || state === 'cancelled' || state === 'interrupted') {
      entry.info.state = state === 'interrupted' ? 'failed' : 'cancelled';
      if (state === 'interrupted') entry.info.error = 'download_failed';
    }
    return {...entry.info};
  }

  list() { return [...this.entries.values()].map(entry => ({...entry.info})); }

  get(id) {
    const entry = this.entries.get(id);
    if (!entry) fail('download_not_found');
    return entry;
  }

  async cancel(id) {
    const entry = this.get(id);
    if (entry.saving || entry.info.state === 'kept') fail('download_already_kept');
    entry.info.state = 'cancelled';
    if (entry.native) {
      await Promise.resolve(entry.nativeItem.cancel?.()).catch(() => {});
      if (entry.nativeItem.filePath) await rm(entry.nativeItem.filePath, {force:true}).catch(() => {});
    } else {
      entry.discarded ??= discard(entry.artifact);
      await entry.discarded;
    }
    return {...entry.info};
  }

  async keep(id) {
    const entry = this.get(id);
    if (entry.saving) return entry.saving;
    if (entry.info.state !== 'ready') fail('download_not_ready');
    if (entry.native && (!entry.nativeItem.filePath || !(await stat(entry.nativeItem.filePath).catch(() => null))))
      fail('download_not_ready');
    const directory = path.join(stateDir,'open-browser-deliveries',this.workspace.id,id);
    const destination = path.join(directory,entry.info.filename);
    entry.saving = (async () => {
      const partial = path.join(directory,'.' + randomUUID() + '.part');
      let savedFile = partial;
      try {
        await mkdir(directory,{recursive:true, mode:0o700});
        if (entry.native) await copyFile(entry.nativeItem.filePath, partial);
        else await entry.artifact.saveAs(partial);
        await chmod(partial,0o600);
        await rename(partial, destination);
        savedFile = destination;
        const output = await this.outputs.publishFile(this.workspace.id, destination, entry.info.filename, entry.info.mimeType);
        entry.info.state = 'kept';
        return {download:{...entry.info},path:destination,output};
      } catch (error) {
        try { await rm(savedFile,{force:true}); }
        finally { entry.saving = undefined; }
        throw error;
      }
    })();
    return entry.saving;
  }

  listOutputs() { return this.outputs.list(this.workspace.id); }

  readOutput(outputId, params) { return this.outputs.read(this.workspace.id, outputId, params); }

  async close() {
    this.closed = true;
    await Promise.all([...this.entries.values()].map(async entry => {
      await entry.saving?.catch(() => {});
      if (entry.native) {
        if (entry.nativeItem.filePath)
          await removeNativeFile(entry.nativeItem.filePath);
      } else {
        await (entry.discarded || discard(entry.artifact));
        await entry.settled;
      }
    }));
    await Promise.all([...this.rejectedNativeFiles].map(file => removeNativeFile(file)));
    this.entries.clear();
    this.nativeById?.clear();
    this.rejectedNativeIds.clear();
    this.rejectedNativeFiles.clear();
    // Native CDP downloads are staged under a workspace-private directory.
    // Remove the directory after records are settled so completed artifacts
    // cannot outlive the workspace or leak across profile restarts.
    await rm(path.join(stateDir, 'open-browser-downloads', this.workspace.id), {recursive: true, force: true}).catch(() => {});
  }
}
