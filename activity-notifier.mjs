import { workspaceView } from './workspace-state.mjs';

// Capture the phase before the operation advances. Deliver only the latest
// snapshot in this turn, even if the previous desktop callback is still busy.
export class ActivityNotifier {
  constructor(onActivity, hasWorkspace) {
    this.onActivity = onActivity;
    this.hasWorkspace = hasWorkspace;
    this.pending = new Map();
  }

  notify(ws) {
    if (!this.onActivity || !this.hasWorkspace(ws.id)) return;
    const previous = this.pending.get(ws.id);
    const snapshot = workspaceView(ws);
    if (previous) {
      previous.snapshot = snapshot;
      return;
    }
    const pending = {snapshot};
    this.pending.set(ws.id, pending);
    void Promise.resolve().then(() => {
      if (this.pending.get(ws.id) !== pending) return;
      this.pending.delete(ws.id);
      if (this.hasWorkspace(ws.id)) return this.onActivity(pending.snapshot);
    }).catch(() => {});
  }

  clear(workspaceId) { this.pending.delete(workspaceId); }
}
