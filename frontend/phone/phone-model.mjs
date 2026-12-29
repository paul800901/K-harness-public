// Pure logic for the phone page: the KPhone bridge wrapper, snapshot reading, labels and the
// "send result unknown" bookkeeping. No DOM or React here so node tests can load it directly.

export const MISSING_BRIDGE = '手機端無法使用：找不到 App 介面。';
const UNREADABLE = '手機 App 的回應無法判讀。';
const NO_ANSWER = '手機 App 沒有回應這項要求。';

// Wraps window.KPhone. Each result is {ok:true,data} | {ok:false,error,unknown}. `unknown` means the
// request may or may not have been accepted (exception or unreadable reply); never retry those by itself.
export function createBridge(host) {
  const native = host?.KPhone;
  if (!native || typeof native.call !== 'function') return null;
  return {
    call(method, params = {}) {
      let raw;
      try {
        raw = native.call(JSON.stringify({method, params}));
      } catch {
        return {ok: false, unknown: true, error: NO_ANSWER};
      }
      let reply;
      try {
        reply = typeof raw === 'string' ? JSON.parse(raw) : null;
      } catch {
        reply = null;
      }
      if (!reply || typeof reply !== 'object' || typeof reply.ok !== 'boolean')
        return {ok: false, unknown: true, error: UNREADABLE};
      if (reply.ok && (method === 'createProject' || method === 'createRoom') && !text(reply.data?.id))
        return {ok: false, unknown: true, error: UNREADABLE};
      if (reply.ok && ['updateRoom', 'moveRoom', 'archiveRoom', 'restoreRoom', 'deleteRoom'].includes(method)
          && reply.data?.id !== params.roomId)
        return {ok: false, unknown: true, error: UNREADABLE};
      if (reply.ok && ['updateProject', 'moveProject', 'archiveProject', 'restoreProject', 'deleteProject', 'recoverProject'].includes(method)
          && (!text(params.projectId) || reply.data?.id !== params.projectId))
        return {ok: false, unknown: true, error: UNREADABLE};
      if (reply.ok && method === 'deleteRooms') {
        const ids = params.roomIds, receipt = reply.data?.roomIds;
        if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length || !Array.isArray(receipt)
            || receipt.length !== ids.length || ids.some((id, i) => !text(id) || id !== receipt[i]))
          return {ok: false, unknown: true, error: UNREADABLE};
      }
      if (reply.ok) return {ok: true, data: reply.data && typeof reply.data === 'object' ? reply.data : {}};
      return {ok: false, unknown: false, error: text(reply.error) || '手機 App 未接受這項要求。'};
    },
    openAccessibility() {
      try {
        if (typeof native.openAccessibility !== 'function') return false;
        native.openAccessibility();
        return true;
      } catch { return false; }
    },
    openPermissions() {
      try {
        if (typeof native.openPermissions !== 'function') return false;
        native.openPermissions();
        return true;
      } catch { return false; }
    },
    // Both only ask Android to show its file picker. true is not "done": the app reports the outcome in a
    // Toast and then sends k-phone-changed.
    importProjectFile(projectId) {
      try {
        if (typeof native.importProjectFile !== 'function') return false;
        native.importProjectFile(projectId);
        return true;
      } catch { return false; }
    },
    exportProjectFile(projectId, name) {
      try {
        if (typeof native.exportProjectFile !== 'function') return false;
        native.exportProjectFile(projectId, name);
        return true;
      } catch { return false; }
    }
  };
}

// ---- Project files. Reads only; a reply that does not match the contract is an error, never "no files". ----

export function listProjectFiles(bridge, projectId) {
  const result = bridge.call('listProjectFiles', {projectId});
  if (!result.ok) return {error: result.error};
  if (!Array.isArray(result.data.files)) return {error: UNREADABLE};
  return {files: list(result.data.files, file => typeof file.name === 'string' && file.name !== '')};
}

export function readProjectFile(bridge, projectId, name) {
  const result = bridge.call('readProjectFile', {projectId, name});
  if (!result.ok) return {error: result.error};
  if (result.data.name !== name || typeof result.data.text !== 'string') return {error: UNREADABLE};
  return {file: result.data};
}

export function fileSize(bytes) {
  if (!Number.isInteger(bytes) || bytes < 0) return '大小未知';
  return bytes < 1024 ? `${bytes} 位元組` : `${Number((bytes / 1024).toFixed(1))} KiB`;
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function list(value, keep) {
  return Array.isArray(value) ? value.filter(item => item && typeof item === 'object' && keep(item)) : [];
}

// Keeps the backend order (pinned first, then the saved order) and drops rows the page cannot place.
// Rooms from an app version without these fields read as not archived, not pinned and with no effort set.
export function readSnapshot(data) {
  const projects = list(data?.projects, p => text(p.id)).map(p => ({
    ...p, archived: Boolean(p.archived), pinned: Boolean(p.pinned), trashed: Boolean(p.trashed)
  }));
  const rooms = list(data?.rooms, r => text(r.id) && text(r.projectId)).map(room => ({
    ...room,
    archived: Boolean(room.archived),
    pinned: Boolean(room.pinned),
    effort: text(room.effort)
  }));
  const runs = list(data?.runs, r => text(r.id) && text(r.roomId));
  const cores = data?.cores && typeof data.cores === 'object' ? data.cores : {};
  return {projects, rooms, runs, cores,
    ...(typeof data?.screenTools === 'boolean' ? {screenTools:data.screenTools} : {})};
}

export const ACTIVE = new Set(['running', 'stopping']);

export function visibleProject(p) {
  return !p.archived && !p.trashed;
}

export function projectPlace(projects, project) {
  const group = projects.filter(p => visibleProject(p) && p.pinned === project.pinned);
  return {position: group.findIndex(p => p.id === project.id) + 1, total: group.length};
}

// Ownership survives a force-stop request until the original process actually exits. Keep the room
// occupied even when neither stop action is available; older snapshots still use their action flags.
export function holdsRoom(run) {
  return run.awaitingTermux === true || run.owned === true || ACTIVE.has(run.status) || run.canForceStop === true || (run.status === 'unknown' && run.canStop === true);
}

// The run whose ordinary stop failed or timed out while the app still owns its direct child (backend
// canForceStop). With runId, only that run: the confirm dialog re-checks the exact run it was opened for.
export function forceTarget(runs, roomId, runId) {
  for (let i = runs.length - 1; i >= 0; i--) {
    const run = runs[i];
    if (run.roomId === roomId && run.canForceStop === true && (runId == null || run.id === runId)) return run;
  }
  return null;
}

export const FORCE_UNKNOWN = '強制結束要求的結果未確認；沒有自動重送，請看工作狀態。';

// What to show after forceStopRun. Success says nothing here: the run's own status (unknown after a forced
// end) comes from the snapshot, so the page never claims the work stopped.
export function forceStopNotice(result) {
  if (result.ok) return '';
  return result.unknown ? FORCE_UNKNOWN : result.error;
}

// The run the stop button belongs to: the latest one in this room that still holds the room.
export function activeRun(runs, roomId) {
  for (let i = runs.length - 1; i >= 0; i--) if (runs[i].roomId === roomId && holdsRoom(runs[i])) return runs[i];
  return null;
}

// Only the backend's canStop enables the stop button; otherwise it stays in place, disabled.
export function stopControl(run) {
  if (run.canStop === true) return {disabled: false, label: '停止這項工作'};
  return {disabled: true, label: run.status === 'stopping' ? '停止中' : '目前無法停止'};
}

export function roomRuns(runs, roomId) {
  return runs.filter(run => run.roomId === roomId);
}

// Why this room cannot be archived, deleted or given another model right now; '' when it can. A run that still
// holds the room and a send whose result is unknown both count.
export function roomLock(runs, pending, roomId) {
  if (pending[roomId]) return '有一則訊息的送出結果未確認';
  const run = activeRun(runs, roomId);
  if (!run) return '';
  return run.status === 'unknown' ? '原工作的結果未確認' : '工作仍在進行';
}

// ---- Room order. The backend moves a room among the listed rooms of its project with the same pin state. ----

export function roomPlace(rooms, roomId) {
  const room = rooms.find(item => item.id === roomId);
  const peers = room
    ? rooms.filter(item => !item.archived && item.projectId === room.projectId && item.pinned === room.pinned)
    : [];
  return {position: peers.findIndex(item => item.id === roomId) + 1, total: peers.length};
}

// Which room to show once this one leaves the list: its neighbour in the project, else any listed room.
export function roomAfter(rooms, roomId) {
  const project = rooms.find(item => item.id === roomId)?.projectId;
  const own = rooms.filter(item => item.projectId === project && (item.id === roomId || !item.archived));
  const at = own.findIndex(item => item.id === roomId);
  return (own[at + 1] ?? own[at - 1])?.id ?? pickRoom(rooms.filter(item => item.id !== roomId));
}

// ---- Model and effort. A setting is always {model, effort} as the app receives it. GPT keeps the effort apart
// ('' = the model's own default); each Gemini effort is its own native model ID, so its effort is always ''. ----

export const NO_SETTING = {model: '', effort: ''};
const EFFORT_NAME = {
  none: '無',
  minimal: '最低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '極高',
  max: '最高',
  ultra: '超高（Ultra）',
  persistent: '持續推理（Persistent）'
};
const EFFORT_ORDER = ['', ...Object.keys(EFFORT_NAME)];

export function effortLabel(level) {
  return level ? EFFORT_NAME[level] ?? level : '模型預設';
}

// {base, level}: what the two pickers show for one setting. The same suffixes as src/gemini-controller.mjs.
export function splitSetting(provider, {model, effort}) {
  if (provider !== 'gemini') return {base: model, level: effort};
  const match = /^(.+)-(low|medium|high|xhigh|max)$/u.exec(model);
  return match ? {base: match[1], level: match[2]} : {base: model, level: ''};
}

export function modelName(base) {
  const words = value => value.split('-').map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
  if (base.startsWith('gemini-')) return words(base.replace(/(\d)-(?=\d(?:-|$))/gu, '$1.'));
  if (base.startsWith('gpt-')) return `GPT-${words(base.slice(4))}`;
  return base;
}

export function settingLabel(provider, setting) {
  if (!setting.model) return '';
  const {base, level} = splitSetting(provider, setting);
  return `${modelName(base)} · ${effortLabel(level)}`;
}

// The models the phone really returned, one row per model with only the efforts it really has:
// [{base, levels: [{level, setting}], first}]. `first` is the level the catalog listed first.
export function modelChoices(provider, core) {
  if (core?.status !== 'ready' || !Array.isArray(core.models)) return [];
  const rows = new Map();
  const add = (base, level, setting) => {
    if (!rows.has(base)) rows.set(base, {base, levels: [], first: level});
    const {levels} = rows.get(base);
    if (!levels.some(item => item.level === level)) levels.push({level, setting});
  };
  for (const model of core.models) {
    if (typeof model !== 'string' || !model) continue;
    const {base, level} = splitSetting(provider, {model, effort: ''});
    add(base, level, {model, effort: ''});
    const efforts = provider === 'gemini' ? null : core.efforts?.[model];
    if (Array.isArray(efforts))
      for (const effort of efforts) if (typeof effort === 'string' && effort) add(base, effort, {model, effort});
  }
  const rank = level => (EFFORT_ORDER.includes(level) ? EFFORT_ORDER.indexOf(level) : EFFORT_ORDER.length);
  for (const row of rows.values()) row.levels.sort((a, b) => rank(a.level) - rank(b.level));
  return [...rows.values()];
}

export function findSetting(choices, base, level) {
  return choices.find(row => row.base === base)?.levels.find(item => item.level === level)?.setting ?? null;
}

export function isListed(provider, choices, setting) {
  const {base, level} = splitSetting(provider, setting);
  return findSetting(choices, base, level) !== null;
}

// Another model keeps the chosen effort when it has it, else takes the one its catalog lists first.
export function settingForModel(provider, choices, base, setting) {
  const row = choices.find(item => item.base === base);
  if (!row) return NO_SETTING;
  return (setting.model && findSetting(choices, base, splitSetting(provider, setting).level)) || findSetting(choices, base, row.first);
}

export const PROVIDER_NAME = {gemini: 'Gemini', gpt: 'GPT', legacy:'舊版 Codex'};

export function coreLabel(core) {
  return {unchecked:'尚未讀取型號', checking:'讀取中…', unavailable:'不可用', ready:'已讀取型號'}[core?.status] ?? '狀態未知';
}

export function coreNotice(core) {
  return text(core?.detail) || '尚未取得手機核心狀態。';
}

// Names of past tool runs; the page itself only starts messages now.
export const TOOL_NAME = {projectFiles: '列出 App 專案檔案', rootCheck: '確認 root'};

export function runStatusText(run) {
  const reason = text(run.error);
  switch (run.status) {
    case 'running':
      return run.awaitingTermux === true ? '等待 Termux 回傳…' : '執行中…';
    case 'stopping':
      return '停止中…';
    case 'completed':
      return run.kind === 'message' ? '' : '已完成';
    case 'failed':
      return `失敗${reason ? `：${reason}` : ''}`;
    case 'stopped':
      return '已停止';
    case 'unknown':
      if (run.kind === 'message' && run.awaitingTermux === false && !run.owned && !run.canStop)
        return reason ? `結果待確認。${reason}` : '結果待確認，沒有自動重跑。';
      if (run.canStop === true) return `狀態未知${reason ? `：${reason}` : ''}（原工作仍可停止）`;
      return `狀態未知${reason ? `：${reason}` : '（沒有自動重跑）'}`;
    default:
      return '狀態未知';
  }
}

// The short word on a tool card's title line; the reason goes below it.
export function statusWord(run) {
  return (
    {running: '執行中…', stopping: '停止中…', completed: '已完成', failed: '失敗', stopped: '已停止', unknown: '狀態未知'}[
      run.status
    ] ?? '狀態未知'
  );
}

export function exitCodeText(run) {
  return Number.isInteger(run.exitCode) ? `退出碼 ${run.exitCode}` : '退出碼未知';
}

// Only a finished `id -u` that printed 0 and exited 0 proves root.
export function rootConfirmed(run) {
  return run.kind === 'rootCheck' && run.status === 'completed' && run.exitCode === 0 && text(run.output) === '0';
}

// ---- Sends whose result is not known yet (kept per room in the page's localStorage) ----
// {requestId, kind, text, state:'sending'|'unconfirmed'}. 'sending' that survives a reload becomes unconfirmed.

export function loadPending(raw) {
  let value;
  try {
    value = JSON.parse(raw ?? '{}');
  } catch {
    return {};
  }
  const pending = {};
  if (!value || typeof value !== 'object') return pending;
  for (const [roomId, item] of Object.entries(value))
    if (item && typeof item.requestId === 'string' && typeof item.kind === 'string')
      pending[roomId] = {requestId: item.requestId, kind: item.kind, text: typeof item.text === 'string' ? item.text : '', ...(typeof item.model === 'string' ? {model:item.model} : {}), ...(typeof item.effort === 'string' ? {effort:item.effort} : {}), state: 'unconfirmed'};
  return pending;
}

// A send is settled once its requestId shows up in a run (backend runs[].requestId).
export function settlePending(pending, runs) {
  const seen = new Set(runs.map(run => run.requestId).filter(Boolean));
  let changed = false;
  const next = {};
  for (const [roomId, item] of Object.entries(pending)) {
    if (seen.has(item.requestId)) changed = true;
    else next[roomId] = item;
  }
  return changed ? next : pending;
}

// The single place a start request's outcome changes the pending entry.
export function afterStart(pending, roomId, result) {
  const next = {...pending};
  if (result.ok || !result.unknown) delete next[roomId];
  else next[roomId] = {...pending[roomId], state: 'unconfirmed'};
  return next;
}

export function newRequestId(cryptoApi = globalThis.crypto) {
  if (cryptoApi?.randomUUID) return cryptoApi.randomUUID();
  const bytes = cryptoApi.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

// Which room to show: the remembered one if it is still listed, else the last listed room; none when every
// room is archived or gone.
export function pickRoom(rooms, remembered) {
  const listed = rooms.filter(room => !room.archived);
  if (remembered && listed.some(room => room.id === remembered)) return remembered;
  return listed.at(-1)?.id ?? null;
}

export function newRoomTitle(now = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  return `新對話 ${now.getMonth() + 1}/${now.getDate()} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

// The setting this room sends with every message; model '' means none was chosen yet.
export function roomSetting(room) {
  return {model: text(room.model), effort: room.provider === 'gemini' ? '' : text(room.effort)};
}
