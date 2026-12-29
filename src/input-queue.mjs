import {readFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {atomicWrite} from './atomic-write.mjs';
import {canInterjectGrok} from '../shared/grok-interjection.mjs';
// K owns only unsent input. Once delivery is attempted the native core owns execution.
export function createInputQueue({
  root,
  getController,
  held = () => false,
  onChange = () => {},
  onVoiceQueueTurn,
  send = (c, data, canDeliver, {automatic}) =>
    canDeliver ? c.steer(automatic || c.state.provider === 'grok'
      ? {...data, ...(automatic ? {automatic} : {}), canDeliver} : data) : c.send(data)
}) {
  let threadId = null,
    rows = [],
    paused = false,
    chain = Promise.resolve(),
    draining = false,
    changing = false,
    writing = 0,
    closed = false,
    timer,
    stopEpoch = 0;
  const editingWrites = new Map();
  const file = id => {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id ?? '')) throw Error('Invalid queue conversation.');
    return path.join(root, '.runtime/input-queues', id + '.json');
  };
  const save = (rollback = () => {}) => {
    const id = threadId;
    if (!id) return Promise.resolve();
    writing++;
    const next = chain
      .catch(() => {})
      .then(async () => {
        if (threadId !== id) return;
        // Capture after earlier operations have committed or rolled back; a queued write must not
        // persist a failed edit/removal from an optimistic snapshot taken before that rollback.
        try {
          await atomicWrite(file(id), JSON.stringify({rows, paused}));
        } catch (error) {
          rollback();
          throw error;
        }
      });
    chain = next;
    return next.finally(() => writing--);
  };
  const notify = () => onChange();
  const hasWorkers = s =>
    (s.workers ?? []).some(
      w =>
        w.executionUnowned !== true &&
        (w.settled === false || ['running', 'starting', 'pending', 'unresolved'].includes(w.status))
    );
  const readyState = (s, id) =>
    s.threadId === id &&
    !s.busy &&
    !(s.status === 'completed' && s.completionPending) &&
    !s.goalPending &&
    !(s.capabilities?.goalContinuesWhileIdle && s.goal?.status === 'active') &&
    !(s.questions ?? []).length &&
    !hasWorkers(s) &&
    ['ready', 'completed', 'failed', 'interrupted'].includes(s.status);
  const ready = () => {
    const s = getController().state;
    return (
      !closed &&
      !draining &&
      !changing &&
      !paused &&
      !held() &&
      readyState(s, threadId) &&
      rows[0]?.status === 'queued' &&
      !editingWrites.has(rows[0])
    );
  };
  const canSteer = s =>
    s.busy && s.status === 'working' && s.capabilities?.steer !== false && !s.goalPending && !s.questions?.length;
  async function deliver(row, mode = 'queue') {
    if (held()) throw Error('新房交接中，訊息留在原房待送。');
    const c = getController(),
      id = threadId,
      epoch = stopEpoch,
      immediate = mode !== 'queue',
      grokTurn = immediate && c.state.provider === 'grok' && c.state.busy ? c.runningWorkId : null,
      automatic = mode === 'steer';
    if (c.state.threadId !== id) throw Error('對話已切換。');
    if (draining) throw Error('已有訊息正在送出。');
    if (changing) throw Error('待送訊息正在儲存，請稍候。');
    if (editingWrites.has(row) || row.status === 'editing') throw Error('請先完成這則訊息的編輯。');
    if (row.status !== 'queued') throw Error('送出狀態未確認，請先查明；不自動重送。');
    if (immediate && c.state.busy && c.state.capabilities?.steer === false)
      throw Error('此核心目前不支援執行中立即送入；訊息與附件保留排隊。');
    if (grokTurn && !canInterjectGrok(row)) throw Error('這則訊息無法插話，已保留在待送佇列。');
    draining = true;
    row.status = 'sending';
    notify();
    let attempted = false;
    let result;
    try {
      await save();
      // A pending enqueue may have rolled back while this save waited behind it.
      if (!rows.includes(row)) return {sent: false};
      const current = getController(),
        s = c.state;
      if (closed || current !== c || threadId !== id || epoch !== stopEpoch || s.threadId !== id)
        throw Error('送出前對話已切換或停止。');
      if ((automatic && !canSteer(s)) || (grokTurn && c.runningWorkId !== grokTurn)) {
        row.status = 'queued';
        await save();
        return {queued: true, id: row.id};
      }
      if (
        s.goalPending ||
        (!immediate && !readyState(s, id)) ||
        (immediate && s.busy && s.capabilities?.steer === false)
      )
        throw Error('送出前對話狀態已改變；訊息保留排隊。');
      if (immediate && s.busy && row.effort && row.effort !== s.effort)
        throw Error('這則待送訊息指定了不同的推理程度，請等目前回合結束再送出。');
      attempted = true;
      const input = {
        text: row.text,
        ...(row.source === 'voice' && !s.busy && onVoiceQueueTurn
          ? {onVoiceTurn: (run, turnId) => onVoiceQueueTurn({threadId: id, queueId: row.id, text: row.text, run, turnId})} : {}),
        attachmentIds: row.attachmentIds ?? [],
        ...(row.source ? {source: row.source} : {}),
        ...(row.effort ? {effort: row.effort} : {})
      };
      const canDeliver = immediate && s.busy
        ? () => !closed && epoch === stopEpoch && threadId === id && getController() === c && c.state.threadId === id &&
          (s.provider !== 'grok' || (!!grokTurn && c.runningWorkId === grokTurn))
        : undefined;
      result = await send(c, input, canDeliver, {automatic});
      if (result?.sent === false) {
        const error = Error('訊息未送出，請查明停止狀態。');
        error.notSent = true;
        throw error;
      }
      rows = rows.filter(x => x.id !== row.id);
      await save();
      return automatic ? {...result, sent: true, steered: true} : result;
    } catch (error) {
      if (rows.includes(row)) row.status = attempted && error.notSent !== true ? 'uncertain' : 'queued';
      if (error.notSent !== true || (!automatic && !(grokTurn && error.queueOnly))) paused = true;
      row.error = error.message;
      await save().catch(() => {});
      // The original draft is already in the queue. Keep one copy even when delivery is uncertain.
      if (automatic) return result?.steered ? {...result, sent: true} : {queued: true, id: row.id};
      throw error;
    } finally {
      draining = false;
      notify();
      api.schedule();
    }
  }
  const api = {
    get state() {
      const s = getController().state;
      return {
        queuedMessages: rows.map(r => ({...r, ...editingWrites.get(r)})),
        queuePaused: paused,
        queueWaitingReason: rows.length && hasWorkers(s) ? '等待子代理完成' : null
      };
    },
    // Loading after an explicit native open reuses the queue, never resumes saved rows.
    async load(id) {
      clearTimeout(timer);
      timer = null;
      await chain.catch(() => {});
      threadId = id;
      rows = [];
      paused = false;
      if (id) {
        try {
          const saved = JSON.parse(await readFile(file(id), 'utf8'));
          rows = (saved.rows ?? []).map(r => ({...r, status: r.status === 'sending' ? 'uncertain' : r.status}));
          paused = rows.length > 0;
        } catch (e) {
          if (e.code !== 'ENOENT') throw e;
        }
      }
      closed = false;
      notify();
    },
    async enqueue({text = '', attachmentIds = [], effort, source}, {steer = false} = {}) {
      if (
        typeof text !== 'string' ||
        text.length > 32000 ||
        (!text.trim() && (!Array.isArray(attachmentIds) || !attachmentIds.length))
      )
        throw Error('請輸入 1–32000 字元的訊息。');
      if (!threadId || getController().state.threadId !== threadId) throw Error('請先開啟對話。');
      if (!Array.isArray(attachmentIds) || attachmentIds.some(x => typeof x !== 'string'))
        throw Error('附件格式無效。');
      const owner = getController(),
        grokTurn = owner.state.provider === 'grok' ? owner.runningWorkId : null,
        epoch = stopEpoch,
        pausedAtStart = paused,
        automatic =
          (!effort || effort === owner.state.effort) && steer && !(paused && rows.length) && canSteer(owner.state);
      const row = {
        id: randomUUID(),
        text,
        attachmentIds,
        ...(source ? {source} : {}),
        ...(effort ? {effort} : {}),
        createdAt: new Date().toISOString(),
        status: 'queued'
      };
      rows.push(row);
      await save(() => {
        rows = rows.filter(r => r !== row);
      });
      notify();
      if (
        automatic &&
        !closed &&
        (!paused || (pausedAtStart && rows.length === 1)) &&
        !draining &&
        !changing &&
        epoch === stopEpoch &&
        owner === getController() &&
        owner.state.threadId === threadId &&
        (owner.state.provider !== 'grok' || (grokTurn && owner.runningWorkId === grokTurn && canInterjectGrok(row))) &&
        rows.includes(row) &&
        row.status === 'queued' &&
        !editingWrites.has(row) &&
        canSteer(owner.state)
      )
        return deliver(row, 'steer');
      api.schedule();
      return {queued: true, id: row.id};
    },
    schedule() {
      if (closed || timer) return;
      timer = setTimeout(() => {
        timer = null;
        if (ready()) void deliver(rows[0]).catch(() => {});
      }, 100);
    },
    async action({id, action, text}) {
      if (changing) throw Error('待送訊息正在儲存，請稍候。');
      if (action === 'resume') {
        if (rows.some(r => r.status === 'uncertain')) throw Error('有送出未確認的訊息，請先查明並移除該筆。');
        const s = getController().state;
        if (!['ready', 'completed', 'working', 'failed', 'interrupted'].includes(s.status))
          throw Error(`目前對話狀態「${s.status}」無法繼續排隊。`);
        changing = true;
        paused = false;
        try {
          await save(() => {
            paused = true;
          });
          return {resumed: true};
        } finally {
          changing = false;
          notify();
          api.schedule();
        }
      }
      const row = rows.find(r => r.id === id);
      if (!row) throw Error('找不到待送訊息，可能已經送出；未修改或重送。');
      if (editingWrites.has(row)) throw Error('這則訊息正在儲存，請稍候。');
      if (['edit-start', 'edit-save', 'edit-cancel'].includes(action)) {
        if (row.status !== (action === 'edit-start' ? 'queued' : 'editing'))
          throw Error('只能編輯尚未送出的待送訊息。');
        if (
          action === 'edit-save' &&
          (typeof text !== 'string' || text.length > 32000 || (!text.trim() && !row.attachmentIds?.length))
        )
          throw Error('請輸入 1–32000 字元的訊息。');
        const before = {text: row.text, status: row.status};
        editingWrites.set(row, before);
        row.status = action === 'edit-start' ? 'editing' : 'queued';
        if (action === 'edit-save') row.text = text;
        try {
          await save(() => Object.assign(row, before));
        } finally {
          editingWrites.delete(row);
        }
        notify();
        api.schedule();
        return {edited: true};
      }
      if (action === 'remove') {
        if (row.status === 'sending') throw Error('訊息正在送出，不能撤回。');
        const index = rows.indexOf(row);
        changing = true;
        rows = rows.filter(r => r !== row);
        try {
          await save(() => rows.splice(index, 0, row));
          return {removed: true};
        } finally {
          changing = false;
          notify();
          api.schedule();
        }
      }
      if (action === 'send-now') return deliver(row, 'now');
      throw Error('未知的佇列操作。');
    },
    async pause() {
      stopEpoch++;
      paused = true;
      clearTimeout(timer);
      timer = null;
      await save();
      notify();
    },
    async close() {
      closed = true;
      await api.pause();
      await chain;
    },
    get sending() {
      return draining || changing || writing > 0 || editingWrites.size > 0;
    }
  };
  return api;
}
