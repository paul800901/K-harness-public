import {workerEnded} from './worker-status.mjs';

// Session-local presentation state: never infer completion from saved history
// or a child's result. A fresh main turn must have actually run in this process.
// onFinished hears once about each such turn that really finished.
export function createCompletionAttention({onFinished = () => {}} = {}) {
  const runs = new Map(),
    unread = new Map();
  let sequence = 0;
  return {
    observe(state) {
      const id = state.threadId;
      if (!id) return;
      let run = runs.get(id);
      if (state.status === 'working' && state.busy) {
        if (!run) runs.set(id, (run = {}));
        run.armed = true;
        run.waitingForMain = false;
        unread.delete(id);
        return;
      }
      if (!run?.armed) return;
      if (['interrupted', 'stopping', 'offline'].includes(state.status)) {
        run.armed = false;
        return;
      }
      if (['failed', 'error', 'uncertain'].includes(state.status)) {
        if (state.busy) return;
        run.armed = false;
        unread.set(id, {sequence: ++sequence, kind: 'attention'});
        return;
      }
      if (state.status !== 'completed' || state.busy) return;
      if (state.completionPending || state.goalError || ['starting', 'active', 'unknown'].includes(state.goal?.status))
        return;
      const waiting = (state.workers ?? []).some(w => w.executionUnowned !== true && !workerEnded(w));
      if (waiting) {
        run.waitingForMain = true;
        return;
      }
      // A child settling is not the parent's final response. Wait for the parent
      // to resume and finish rather than announce its earlier waiting message.
      if (
        run.waitingForMain ||
        state.workerConnection === 'failed' ||
        state.questions?.length ||
        state.queuedMessages?.length ||
        state.error
      )
        return;
      run.armed = false;
      unread.set(id, {sequence: ++sequence});
      onFinished(state);
    },
    get state() {
      return {sequence, unread: [...unread].map(([threadId, item]) => ({threadId, ...item}))};
    },
    markViewed({threadId, sequence: seen} = {}) {
      // A delayed acknowledgement must not clear a newer completion.
      if (unread.has(threadId) && unread.get(threadId).sequence === seen) {
        unread.delete(threadId);
        return true;
      }
      return false;
    },
    forget(id) {
      runs.delete(id);
      unread.delete(id);
    }
  };
}
