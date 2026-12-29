import {formatElapsed} from '../shared/conversation-groups.mjs';
import {workerEnded as endedWorker} from '../src/worker-status.mjs';
import {modelProvider as providerOf} from '../shared/model-provider.mjs';

export const QUIET_WORK_MS = 5 * 60 * 1000;
const age = (at, now) => (Number.isFinite(at) ? Math.max(0, now - at) : null);
export const statusLabel = {
  running: '執行中',
  starting: '準備中',
  pending: '等待中',
  completed: '已完成',
  failed: '失敗',
  cancelled: '已取消',
  canceled: '已取消',
  stopped: '已停止',
  interrupted: '已中斷',
  ended: '已結束，結果未知'
};
// 'ended' is the summary status workerDetails gives a settled worker without a native status.
export const workerEnded = worker => endedWorker(worker) || (worker.settled !== false && worker.status === 'ended');
// A main-agent handling note is separate from native execution settlement.
export const workerReconciled = worker =>
  !workerEnded(worker) && worker.executionUnowned === true && !!worker.reconciliation?.reviewedAt;
export const currentWorkers = state =>
  Array.isArray(state.workerDetails)
    ? state.workerDetails.filter(w => w.conversationId === state.threadId)
    : (state.workers ?? []).filter(w => w.kind !== 'command');
const eventTime = value => (typeof value === 'number' ? value : Date.parse(value ?? ''));
export function workerHealth(worker, online = true, now = Date.now()) {
  if (workerEnded(worker))
    return {
      kind: worker.status === 'failed' ? 'danger' : 'muted',
      text: statusLabel[worker.status] ?? '已結束，結果未知'
    };
  if (workerReconciled(worker)) return {kind: 'muted', unknown: true, text: '已留查核註記 · 原執行結果仍未知'};
  if (worker.executionUnowned === true)
    return {
      kind: 'warning',
      unknown: true,
      historicalUnconfirmed: true,
      text: '舊工單結果待確認 · 重啟後無法確認執行結果'
    };
  if (!online || worker.workerConnection === 'failed' || !['running', 'starting', 'pending'].includes(worker.status))
    return {kind: 'warning', unknown: true, text: worker.status === 'failed' ? '失敗 · 停止尚待確認' : '狀態待確認'};
  if (worker.confirmationReason || worker.pendingQuestion || worker.waitingForApproval)
    return {kind: 'confirmation', text: worker.pendingQuestion || worker.confirmationReason === '等待主代理回答'
      ? '等待主代理回答' : '等待核准／回答'};
  if (worker.inspection?.kind === 'quota' && (worker.inspection.until == null || worker.inspection.until > now))
    return {kind: 'warning', quota: true, text: worker.inspection.attemptSettled
      ? '額度已用完 · 本次執行已結束' : '額度已用完 · 工單尚未確認停止'};
  const last = eventTime(worker.lastActivityAt ?? worker.activity?.lastEventAt),
    start = eventTime(worker.activity?.startedAt ?? worker.startedAt);
  const quiet = age(last, now) ?? age(start, now);
  if (quiet !== null && quiet >= QUIET_WORK_MS)
    return {kind: 'waiting', quiet: true, text: `已 ${formatElapsed(quiet)}無新活動回報 · 等待原工單回報`};
  const phase = {tool: '等待工具回報', worker: '等待其子代理回報', compacting: '正在壓縮脈絡'}[worker.activity?.phase];
  return {
    kind: 'running',
    text: `${phase ?? statusLabel[worker.status]} · ${Number.isFinite(last) ? `最近活動 ${formatElapsed(age(last, now))}前` : '尚無活動時間回報'}`
  };
}
const workerWaiting = worker =>
  ['pending', 'starting'].includes(worker.status) || ['tool', 'worker'].includes(worker.activity?.phase);
export function workerPreviewStatus(row, online, now) {
  const health = workerHealth(row, online, now);
  if (health.unknown) return '待確認';
  if (health.quota) return '額度已用完';
  if (health.quiet) return '暫無新活動';
  if (health.kind === 'confirmation') return health.text;
  if (workerWaiting(row)) return '等待';
  return row.status === 'running' ? '執行中' : '待確認';
}
export function pendingWorkerSummary(rows, online = true, now = Date.now()) {
  const pending = rows.filter(w => !workerEnded(w) && w.executionUnowned !== true),
    historicalUnconfirmed = rows.filter(w => !workerEnded(w) && w.executionUnowned === true && !workerReconciled(w)),
    health = pending.map(w => workerHealth(w, online, now));
  return {
    count: pending.length,
    unknown: health.filter(h => h.unknown).length,
    quota: health.filter(h => h.quota).length,
    quiet: health.filter(h => h.quiet).length,
    confirmation: health.filter(h => h.kind === 'confirmation').length,
    healthy: health.filter(h => h.kind === 'running').length,
    working: health.filter((h, index) => h.kind === 'running' && !workerWaiting(pending[index])).length,
    waiting: health.filter((h, index) => h.kind === 'running' && workerWaiting(pending[index])).length,
    historicalUnconfirmed: historicalUnconfirmed.length
  };
}
export function workerSummaryText(summary) {
  const parts = [
    summary.working ? `工作中 ${summary.working}` : '',
    summary.waiting ? `等待 ${summary.waiting}` : '',
    summary.confirmation ? `待核准／回答 ${summary.confirmation}` : '',
    summary.quota ? `額度已用完 ${summary.quota}` : '',
    summary.quiet ? `暫無新活動 ${summary.quiet}` : '',
    summary.unknown ? `待確認 ${summary.unknown}` : ''
  ].filter(Boolean);
  return parts.length ? `子代理 · ${parts.join(' · ')}` : '';
}
export function workStatus(state, online = true, now = Date.now()) {
  if (!online) return {kind: 'danger', text: '後端斷線 · 無法確認工作狀態'};
  if (state.handingOff) return {kind: 'waiting', text: state.continuation?.sending
    ? '交接已開始送出 · 等待新房確認' : '新房交接中 · 追問留在原房排隊，按停止可取消交接'};
  const connected =
    !['offline', 'error', 'uncertain', 'connecting'].includes(state.status) && state.workerConnection !== 'failed';
  const children = pendingWorkerSummary(currentWorkers(state), connected, now);
  const pendingText = [
    state.backgroundWork,
    workerSummaryText(children),
    children.historicalUnconfirmed ? `舊工單結果待確認：${children.historicalUnconfirmed} 個` : ''
  ]
    .filter(Boolean)
    .join(' · ');
  const terminal = {
    offline: '核心已斷線',
    error: '連線失敗',
    failed: '工作失敗',
    uncertain: '工作狀態待確認',
    connecting: '正在載入對話…',
    stopping: '正在停止背景工作…',
    interrupted: '已停止'
  };
  if (terminal[state.status])
    return {
      kind: ['connecting', 'stopping', 'interrupted'].includes(state.status)
        ? 'muted'
        : state.status === 'uncertain'
          ? 'warning'
          : 'danger',
      text: terminal[state.status] + (pendingText ? ` · ${pendingText}` : '')
    };
  if (state.questions?.length) return {kind: 'confirmation', text: ['等待你的確認', state.backgroundWork].filter(Boolean).join(' · ')};
  if (!state.busy && state.status !== 'working')
    return pendingText
      ? {
          kind:
            children.unknown || children.quota || children.confirmation || children.historicalUnconfirmed
              ? 'warning'
              : 'waiting',
          text: `主代理待命 · ${pendingText}`
        }
      : state.completionPending
        ? {kind: 'waiting', text: '等待結果交接'}
        : null;
  const a = state.activity,
    recent = age(a?.lastEventAt, now),
    waiting = age(a?.phaseSince, now);
  const freshness = recent === null ? '尚無核心活動回報' : `最近活動 ${formatElapsed(recent)}前`;
  const retry = (state.notices ?? []).findLast(n => n.willRetry && !n.resolved);
  if (retry) return {kind: 'warning', text: `原生核心重連中 · ${freshness}`};
  const quiet = recent ?? age(a?.startedAt, now);
  const stale = quiet !== null && quiet >= QUIET_WORK_MS;
  // Self-hosted: no evidence separates local model preparation from waiting for its reply.
  const starting =
    (state.provider ?? providerOf(state.model)) === 'gemma' ? '正在準備自架模型或等待回覆' : '等待核心回報';
  const phase = !a
    ? '工作狀態待確認'
    : ({starting, tool: '等待工具回報', worker: '等待子代理回報', compacting: '正在壓縮工作脈絡'}[a.phase] ??
      (stale ? '工作尚未結束' : '執行中'));
  const wait = !stale && ['tool', 'worker'].includes(a?.phase) && waiting !== null ? ` ${formatElapsed(waiting)}` : '';
  const detail = stale ? `已 ${formatElapsed(quiet)}無新活動回報` : freshness;
  return {
    kind: stale || !a ? 'warning' : 'running',
    text: [`${phase}${wait} · ${detail}`, a?.phase === 'worker' ? pendingText : state.backgroundWork].filter(Boolean).join(' · ')
  };
}
