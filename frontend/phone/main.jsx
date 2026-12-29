// K 手機端: the page packed into the Android app (https://phone.k.invalid/index.html). It only reads and
// writes through window.KPhone; without the bridge it says so and shows no data. Switching to 電腦 is
// native and never reaches this page as a start or stop.
import React, {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {createRoot} from 'react-dom/client';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  Archive,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  Ellipsis,
  FileText,
  FolderOpen,
  Info,
  Menu,
  MessageSquarePlus,
  Mic,
  Monitor,
  Pencil,
  Pin,
  PinOff,
  Plus,
  SlidersHorizontal,
  Smartphone,
  Square,
  Upload,
  X
} from 'lucide-react';
import {
  MISSING_BRIDGE,
  NO_SETTING,
  PROVIDER_NAME,
  TOOL_NAME,
  activeRun,
  afterStart,
  coreLabel,
  coreNotice,
  createBridge,
  effortLabel,
  exitCodeText,
  fileSize,
  findSetting,
  forceStopNotice,
  forceTarget,
  holdsRoom,
  isListed,
  listProjectFiles,
  loadPending,
  modelChoices,
  modelName,
  newRequestId,
  newRoomTitle,
  pickRoom,
  projectPlace,
  readProjectFile,
  readSnapshot,
  roomAfter,
  roomLock,
  roomPlace,
  roomRuns,
  roomSetting,
  rootConfirmed,
  runStatusText,
  settingForModel,
  settingLabel,
  settlePending,
  splitSetting,
  statusWord,
  stopControl,
  visibleProject
} from './phone-model.mjs';
import {ArchiveManager, BatchDelete, ProjectDelete, ProjectMenu, projectLabel, useDeleteConfirmation} from './management.jsx';
import {speechGap, usePhoneVoice} from './dictation.mjs';
import './phone.css';

const ROOM_KEY = 'k-phone-room',
  PROJECT_KEY = 'k-phone-project',
  DELETE_KEY = 'k-phone-check-deletion:',
  PENDING_KEY = 'k-phone-pending',
  DRAFT_KEY = 'k-phone-draft:';

function storageGet(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function storageSet(key, value) {
  try {
    if (value == null || value === '') localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    return true;
  } catch {
    return false; // storage full or blocked
  }
}
// Read once when the page opens; from then on the drafts in memory are the latest ones.
function loadDrafts() {
  try {
    return Object.fromEntries(
      Object.entries(localStorage)
        .filter(([key]) => key.startsWith(DRAFT_KEY))
        .map(([key, text]) => [key.slice(DRAFT_KEY.length), {text, saved: true}])
    );
  } catch {
    return {};
  }
}

function App() {
  const bridge = useMemo(() => createBridge(window), []);
  const [snap, setSnap] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [roomId, setRoomId] = useState(() => storageGet(ROOM_KEY));
  const [pending, setPendingState] = useState(() => loadPending(storageGet(PENDING_KEY)));
  const pendingRef = useRef(pending);
  const [roomErrors, setRoomErrors] = useState({});
  const [sidebar, setSidebar] = useState(false);
  const [panel, setPanel] = useState(false);
  const [place, setPlace] = useState(false); // the 工作位置 sheet
  const [tools, setTools] = useState(false);
  const [files, setFiles] = useState(null); // {projectId, name}: the project it was opened for; name = file being viewed
  const [dialog, setDialog] = useState(null); // {kind, roomId?, parent?, error?, notice?}; closing returns to parent
  const [actionError, setActionError] = useState('');
  const [readNotice, setReadNotice] = useState('');
  const [drafts, setDrafts] = useState(loadDrafts); // roomId -> {text, saved}; '' is a cleared draft
  const draftsRef = useRef(drafts);
  const unverifiedDeletes = useRef(new Set());

  // Pending sends are written before the bridge call so a page lost mid-call still knows its requestId.
  const setPending = useCallback(next => {
    pendingRef.current = next;
    storageSet(PENDING_KEY, Object.keys(next).length ? JSON.stringify(next) : null);
    setPendingState(next);
  }, []);

  const setDraft = useCallback((room, text) => {
    draftsRef.current = {...draftsRef.current, [room]: {text, saved: storageSet(DRAFT_KEY + room, text)}};
    setDrafts(draftsRef.current);
    return draftsRef.current[room].saved;
  }, []);

  // Once an unconfirmed message is known to be accepted, the same text left in that room's draft would be
  // sent twice by the next tap; clear it. Other rooms and newer text stay as they are.
  const dropSentDraft = useCallback((room, item) => {
    if (item?.kind === 'message' && draftsRef.current[room]?.text.trim() === item.text) setDraft(room, '');
  }, [setDraft]);

  // Returns the snapshot it read, or null.
  const refresh = useCallback(() => {
    if (!bridge) return null;
    const result = bridge.call('snapshot');
    if (!result.ok) {
      setLoadError(result.error);
      return null;
    }
    const next = readSnapshot(result.data);
    // A missing list or a dropped row cannot establish deletion or release a room lock.
    const projectIds = new Set(next.projects.map(p => p.id)), roomIds = new Set(next.rooms.map(r => r.id));
    if (['projects', 'rooms', 'runs'].some(key => !Array.isArray(result.data[key]) || next[key].length !== result.data[key].length)
        || projectIds.size !== next.projects.length || roomIds.size !== next.rooms.length
        || next.rooms.some(r => !projectIds.has(r.projectId)) || next.runs.some(r => !roomIds.has(r.roomId))) {
      setLoadError('手機資料不完整，請重新讀取。');
      return null;
    }
    setSnap(next);
    setLoadError('');
    // If the delete reply and the immediate read both failed, reconcile once on the next complete read.
    // Never issue another delete, and never clear a draft for a room we didn't explicitly try to delete.
    if (unverifiedDeletes.current.size) {
      const checked = [...unverifiedDeletes.current];
      const removed = checked.filter(id => !roomIds.has(id));
      let cleared = true;
      for (const id of checked) {
        if (roomIds.has(id) || setDraft(id, '')) storageSet(DELETE_KEY + id, null);
        else cleared = false;
      }
      setRoomErrors(errors => Object.fromEntries(Object.entries(errors).filter(([id]) => roomIds.has(id))));
      const notice = [
        removed.length && `已確認刪除 ${removed.length} 個對話的 K 紀錄。`,
        removed.length < checked.length && `核對完成，${checked.length - removed.length} 個對話未刪除。`,
        !cleared && '手機上的草稿可能仍保留。'
      ].filter(Boolean).join('');
      // A read (even in the background) must never re-arm a focused delete action.
      setDialog(open => {
        const parent = open?.kind === 'archive' ? open : open?.parent;
        return parent?.kind === 'archive'
          ? {kind: 'archive', notice, previous: {query: parent.previous?.query, ids: []}} : open;
      });
      if (!['archive', 'batchDelete', 'delete'].includes(layers.current.dialog?.kind))
        setReadNotice(notice);
      unverifiedDeletes.current.clear();
    }
    const before = pendingRef.current,
      settled = settlePending(before, next.runs);
    if (settled === before) return next;
    for (const [room, item] of Object.entries(before)) if (!settled[room]) dropSentDraft(room, item);
    setPending(settled);
    return next;
  }, [bridge, setPending, dropSentDraft, setDraft]);

  // k-phone-changed can arrive many times a second while a reply streams; read at most every 200ms.
  const timer = useRef(null);
  const scheduleRefresh = useCallback(() => {
    if (timer.current) return;
    timer.current = setTimeout(() => {
      timer.current = null;
      refresh();
    }, 200);
  }, [refresh]);

  useEffect(() => {
    // A WebView may have closed after submitting the confirmation. Only reconcile its stored draft.
    for (const id of Object.keys(draftsRef.current))
      if (storageGet(DELETE_KEY + id) === '1') unverifiedDeletes.current.add(id);
    refresh();
    const visible = () => document.visibilityState === 'visible' && scheduleRefresh();
    window.addEventListener('k-phone-changed', scheduleRefresh);
    document.addEventListener('visibilitychange', visible);
    return () => {
      window.removeEventListener('k-phone-changed', scheduleRefresh);
      document.removeEventListener('visibilitychange', visible);
      clearTimeout(timer.current);
      timer.current = null;
    };
  }, [refresh, scheduleRefresh]);

  // Keep hidden rows for receipt reconciliation. Only present rooms whose project is visible.
  const allProjects = snap?.projects ?? [], projects = allProjects.filter(visibleProject);
  const visibleIds = new Set(projects.map(p => p.id));
  const allRooms = (snap?.rooms ?? []).filter(r => visibleIds.has(r.projectId));
  const managed = dialog?.manageId && allProjects.find(p => p.id === dialog.manageId && !p.trashed &&
    p.archived === Boolean(dialog.fromArchive));
  // A missing room invalidates its menu as well as any form opened from it.
  const dialogRoom = (dialog?.roomId && allRooms.find(r => r.id === dialog.roomId && r.archived === (dialog.kind === 'delete'))) || null;
  const shown = dialog?.kind === 'room' && !projects.length ? null
    : dialog?.manageId && !managed ? (dialog.fromArchive ? dialog.parent : null)
    : dialog?.roomId && !dialogRoom ? (dialog.parent?.roomId ? null : dialog.parent ?? null) : dialog;
  useEffect(() => {
    if (shown !== dialog) setDialog(shown);
  }, [dialog, shown]);
  const visibleFiles = files && visibleIds.has(files.projectId) ? files : null;
  useEffect(() => {
    if (files && !visibleFiles) setFiles(null);
  }, [files, visibleFiles]);

  // Android back: close this page's layers first; false lets the shell leave. Never switches sides.
  const layers = useRef({});
  layers.current = {dialog: shown, place, tools, files: visibleFiles, panel, sidebar};
  // Only the top sheet should receive keyboard focus or accessibility actions.
  useLayoutEffect(() => {
    const page = document.querySelector('.kp-app');
    if (!page) return;
    const top = page.querySelectorAll(':scope > .kp-layer');
    const active = top[top.length - 1];
    for (const item of page.children) item.inert = Boolean(active && item !== active);
  });
  useEffect(() => {
    window.KPhoneUI = {
      back() {
        const open = layers.current;
        const close = (key, set, next = false) => {
          layers.current = {...open, [key]: next};
          set(next);
          return true;
        };
        if (open.dialog) return close('dialog', setDialog, open.dialog.parent ?? null);
        if (open.place) return close('place', setPlace);
        if (open.tools) return close('tools', setTools);
        if (open.files) return close('files', setFiles, open.files.name ? {...open.files, name: null} : null);
        if (open.panel) return close('panel', setPanel);
        if (open.sidebar) return close('sidebar', setSidebar);
        return false;
      }
    };
    const escape = event => {
      if (event.key === 'Escape' && !event.defaultPrevented && !event.repeat && window.KPhoneUI.back()) event.preventDefault();
    };
    window.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('keydown', escape);
      delete window.KPhoneUI;
    };
  }, []);

  const rooms = allRooms.filter(r => !r.archived),
    archived = allRooms.filter(r => r.archived),
    runs = snap?.runs ?? [];
  const archivedCount = archived.length + allProjects.filter(p => p.archived && !p.trashed).length;
  const hasTrash = allProjects.some(p => p.trashed);
  const projectRooms = managed ? snap.rooms.filter(r => r.projectId === managed.id) : [];
  const displayProject = managed && {...managed, name: projectLabel(allProjects, managed)};
  const readLock = loadError ? '尚未確認最新的手機資料' : '';
  const projectLock = readLock || projectRooms.map(r => roomLock(runs, pending, r.id)).find(Boolean) || '';
  const batch = dialog?.batchIds?.map(id => archived.find(r => r.id === id)).filter(Boolean) ?? [];
  const batchLock = batch.length !== dialog?.batchIds?.length ? '清單已變更，請返回重新選取'
    : batch.map(r => roomLock(runs, pending, r.id)).find(Boolean) || '';
  const currentRoomId = snap ? pickRoom(rooms, roomId) : null;
  const room = rooms.find(r => r.id === currentRoomId) ?? null;
  const provider = room?.provider;
  const core = snap?.cores?.[provider] ?? {};
  const setting = room ? roomSetting(room) : NO_SETTING;
  // A room keeps its own setting after a restart, before the catalog is read again.
  const canUseModel = provider !== 'legacy' && core.status !== 'unavailable' && Boolean(setting.model);
  const [projectChoice, setProjectChoice] = useState(() => storageGet(PROJECT_KEY));
  const selectProject = id => {
    setProjectChoice(id);
    storageSet(PROJECT_KEY, id);
  };
  const projectId = room?.projectId ?? (projects.some(p => p.id === projectChoice) ? projectChoice : projects.at(-1)?.id) ?? null;
  const project = projects.find(p => p.id === projectId) ?? null;

  const selectRoom = useCallback(id => {
    setRoomId(id);
    storageSet(ROOM_KEY, id);
  }, []);

  const setRoomError = (id, message) => setRoomErrors(errors => ({...errors, [id]: message}));
  const clearRoomError = id =>
    setRoomErrors(errors => {
      if (!errors[id]) return errors;
      const next = {...errors};
      delete next[id];
      return next;
    });

  const [toolsForMessage, setToolsForMessage] = useState({});
  useLayoutEffect(() => { setToolsForMessage({}); }, [currentRoomId]);
  const start = (targetRoom, text) => {
    const permissions = toolsForMessage.room === targetRoom ? toolsForMessage : {};
    setToolsForMessage({});
    if (pendingRef.current[targetRoom]) return false;
    const item = {requestId: newRequestId(), kind: 'message', text, ...setting, state: 'sending'};
    setPending({...pendingRef.current, [targetRoom]: item});
    clearRoomError(targetRoom);
    const result = bridge.call('startRun', {
      roomId: targetRoom,
      requestId: item.requestId,
      kind: item.kind,
      text: item.text,
      model: item.model,
      effort: item.effort,
      allowFiles: !!permissions.allowFiles,
      allowScreen: !!permissions.allowScreen,
      allowCapture: !!permissions.allowScreen && !!permissions.allowCapture,
      allowCommands: !!permissions.allowCommands
    });
    setPending(afterStart(pendingRef.current, targetRoom, result));
    if (!result.ok && !result.unknown) setRoomError(targetRoom, result.error);
    refresh();
    return result.ok;
  };

  const stop = run => {
    const result = bridge.call('stopRun', {roomId: run.roomId, runId: run.id});
    if (!result.ok)
      setRoomError(run.roomId, result.unknown ? '停止要求的結果未確認；沒有自動重送，請看工作狀態。' : result.error);
    refresh();
  };

  // Only from the confirm dialog, for the run it was opened for. One call per confirmation, never retried.
  const forceStop = target => {
    setDialog(null);
    clearRoomError(target.roomId);
    const notice = forceStopNotice(
      bridge.call('forceStopRun', {roomId: target.roomId, runId: target.id, confirmed: true})
    );
    if (notice) setRoomError(target.roomId, notice);
    refresh();
  };

  // One call, never sent again by itself. When the reply is lost, the snapshot read right after it decides:
  // `done` true means the change did take effect.
  const simple = (method, params, onError, done) => {
    const result = bridge.call(method, params);
    const next = refresh();
    if (result.ok) return result;
    if (result.unknown && next && done?.(next)) return {ok: true, data: {}};
    if ((method === 'deleteRoom' || method === 'deleteRooms') && result.unknown && !next) {
      for (const id of params.roomIds ?? [params.roomId]) unverifiedDeletes.current.add(id);
      onError('無法確認是否刪除，請先重新讀取對話清單。', true);
      return result;
    }
    onError(result.unknown ? `${result.error}請看目前狀態後再決定是否重試。` : result.error, result.unknown);
    return result;
  };

  const closeDialog = () => setDialog(shown?.parent ?? null);
  const dialogError = error => setDialog(open => open && {...open, error, notice: ''});
  const reread = loadError ? () => {
    if (refresh()) setDialog(open => open?.error ? {...open, error: ''} : open);
  } : null;
  const projectAction = (method, target, params, done) => {
    if (loadError) return false;
    const {ok} = simple(method, {projectId: target.id, ...params}, dialogError, next => {
      const p = next.projects.find(item => item.id === target.id);
      return p && done(p, next.projects);
    });
    if (ok) dialogError('');
    return ok;
  };
  const hideProject = trash => {
    if (!managed || projectLock || loadError) return;
    if (!projectAction(trash ? 'deleteProject' : 'archiveProject', managed, trash ? {confirmed: true} : {},
        p => trash ? p.trashed : p.archived && !p.trashed)) return;
    if (managed.id === projectId) {
      const remaining = rooms.filter(r => r.projectId !== managed.id);
      const nextId = pickRoom(remaining);
      selectRoom(nextId);
      selectProject(remaining.find(r => r.id === nextId)?.projectId ?? projects.find(p => p.id !== managed.id)?.id ?? null);
    }
    setDialog(shown.fromArchive ? {kind: 'archive', notice: '已移到專案回收筒。'} : null);
  };
  const bringBack = (target, recover) => {
    if (projectAction(recover ? 'recoverProject' : 'restoreProject', target, {},
        p => !p.trashed && p.archived === (recover && target.archived))) {
      const destination = recover && target.archived ? '已封存專案' : '專案清單';
      setDialog({kind: 'archive', notice: `已將「${target.name}」移回${destination}。`});
    }
  };
  const roomAction = (method, params, done) => {
    const {ok} = simple(method, params, dialogError, next => done(next.rooms.find(r => r.id === params.roomId), next.rooms));
    if (ok) setDialog(open => (open?.error ? {...open, error: ''} : open));
    return ok;
  };

  const renameRoom = (target, title) => {
    if (title === target.title || roomAction('updateRoom', {roomId: target.id, title}, r => r?.title === title))
      setDialog(shown.parent?.parent ?? null);
  };
  const pinRoom = target => {
    const pinned = !target.pinned;
    if (roomAction('updateRoom', {roomId: target.id, pinned}, r => r?.pinned === pinned)) setDialog(shown.parent ?? null);
  };
  const moveRoom = (target, position, params) =>
    roomAction('moveRoom', {roomId: target.id, ...params}, (r, next) => roomPlace(next, target.id).position === position);
  const saveSetting = (target, value) => {
    const {model, effort} = value;
    const same = r => Boolean(r) && roomSetting(r).model === model && roomSetting(r).effort === effort;
    if (roomAction('updateRoom', {roomId: target.id, model, effort}, same)) setDialog(null);
  };
  // The draft stays with the archived room; only a confirmed delete clears it.
  const archiveRoom = target => {
    const next = roomAfter(rooms, target.id);
    if (!roomAction('archiveRoom', {roomId: target.id}, r => r?.archived === true)) return;
    if (target.id === currentRoomId) {
      selectProject(target.projectId);
      selectRoom(next);
    }
    setDialog(null);
  };
  const restoreRoom = target => {
    if (roomAction('restoreRoom', {roomId: target.id}, r => r?.archived === false))
      setDialog({kind: 'archive', notice: `已將「${target.title}」移回清單。`});
  };
  const deleteSelection = (targets, multiple) => {
    const ids = targets.map(r => r.id);
    if (loadError || !ids.length || (multiple && batchLock)
        || ids.some(id => roomLock(runs, pendingRef.current, id) || unverifiedDeletes.current.has(id))) {
      dialogError('清單或工作狀態已變更，請返回重新確認。');
      return;
    }
    // Prepare every draft before sending the single native transaction. If storage is full, undo only
    // the markers created here. A prior, unresolved deletion must keep its original marker.
    const marked = [];
    let reading = true;
    try {
      for (const id of ids) {
        reading = true;
        const saved = localStorage.getItem(DRAFT_KEY + id);
        if (!saved || localStorage.getItem(DELETE_KEY + id) === '1') continue;
        reading = false;
        localStorage.setItem(DELETE_KEY + id, '1');
        marked.push(id);
      }
    } catch {
      for (const id of marked) storageSet(DELETE_KEY + id, null);
      dialogError(reading ? '無法讀取手機上的草稿，這次沒有送出刪除要求。請稍後再試。'
        : '手機無法儲存草稿的核對資料，這次沒有送出刪除要求。請先確認儲存空間，或移回清單處理草稿。');
      return;
    }
    const params = multiple ? {roomIds: ids, confirmed: true} : {roomId: ids[0], confirmed: true};
    const {ok} = simple(multiple ? 'deleteRooms' : 'deleteRoom', params, dialogError,
      next => !next.rooms.some(r => ids.includes(r.id)));
    if (!ok) {
      for (const id of marked) if (!unverifiedDeletes.current.has(id)) storageSet(DELETE_KEY + id, null);
      return;
    }
    let cleared = true;
    for (const id of ids) {
      if (setDraft(id, '')) storageSet(DELETE_KEY + id, null);
      else cleared = false;
      clearRoomError(id);
    }
    const label = multiple ? ` ${ids.length} 個對話` : `「${targets[0].title}」`;
    setDialog({kind: 'archive', notice: cleared ? `已刪除${label}的 K 紀錄。`
      : `已刪除${label}的對話紀錄，但手機上的草稿可能仍保留。`});
  };

  // After a lost reply the new item may already exist, so the form closes instead of staying ready to send again.
  const createFailed = (error, unknown) => {
    if (!unknown) return dialogError(error);
    setDialog(null);
    setSidebar(false);
    setActionError(error);
  };

  const createProject = (name, provider, value) => {
    const result = simple('createProject', {name}, createFailed);
    if (!result.ok) return;
    selectProject(result.data.id);
    // The project exists now: if its first room is refused, only the room form is left open.
    setDialog({kind: 'room', projectId: result.data.id, initial: {provider, value}});
    createRoom(result.data.id, provider, newRoomTitle(), value);
  };

  const newRoom = projectId => setDialog({kind:'room', projectId});

  const createRoom = (targetProject, provider, title, {model, effort}) => {
    const result = simple('createRoom', {projectId: targetProject, title, provider, ...(model ? {model, effort} : {})}, createFailed);
    if (result.ok) {
      selectRoom(result.data.id);
      setDialog(null);
      setSidebar(false);
    }
  };

  const checkModels = (target, onError = setActionError) => simple('refreshCore', {provider: target}, onError);
  const checkInDialog = target => checkModels(target, dialogError).ok && dialogError('');
  const permissions = () => {
    if (!bridge.openPermissions()) setActionError('請在 Android 設定開啟這個 App 的 Termux 權限。');
  };

  // Only from a tap on 電腦: close the sheet, then hand over within the same user action. Nothing else is
  // sent; the draft, attachments and current room stay as they are.
  const openComputer = () => {
    setPlace(false);
    layers.current = {...layers.current, place: false};
    if (typeof window.KPhone?.openComputer !== 'function') {
      setActionError('這個 App 版本沒有提供切換到電腦，仍在手機上工作。');
      return;
    }
    try {
      window.KPhone.openComputer();
    } catch {
      setActionError('無法切換到電腦，仍在手機上工作。');
    }
  };
  const running = room ? activeRun(runs, room.id) : null;
  const voice = usePhoneVoice({
    initialBundled: () => storageGet('k-phone-dictation') !== 'android',
    room: currentRoomId, exists: id => rooms.some(r => r.id === id),
    setting: JSON.stringify([provider, setting.model, setting.effort]),
    blocked: !!(loadError || sidebar || dialog || files || place),
    canSend: canUseModel && !running && !pending[currentRoomId],
    read: id => draftsRef.current[id]?.text ?? '', save: setDraft, send: start
  });
  const placeSheet = place && <PlaceSheet onClose={() => setPlace(false)} onComputer={openComputer} />;

  if (!bridge)
    return (
      <div className="kp-fatal" role="alert">
        <p>{MISSING_BRIDGE}</p>
      </div>
    );

  // Without data the header still offers 工作位置, so 電腦 stays reachable.
  if (!snap)
    return (
      <div className="kp-app">
        <header className="kp-header">
          <div className="kp-heading kp-heading-static kp-heading-alone">
            <div className="kp-title">K 執行中樞</div>
            <div className="kp-subtitle">手機端</div>
          </div>
          <PlaceButton onClick={() => setPlace(true)} />
        </header>
        <div className="kp-empty" role="alert">
          {loadError ? (
            <>
              <p>無法讀取手機資料：{loadError}</p>
              <button type="button" className="kp-button" onClick={refresh}>
                重新讀取
              </button>
            </>
          ) : (
            <p>正在讀取手機資料…</p>
          )}
        </div>
        {placeSheet}
      </div>
    );

  const forcible = room ? forceTarget(runs, room.id) : null;
  const roomPending = room ? pending[room.id] : null;
  const draft = room ? drafts[room.id] : null;
  const shownSetting = setting.model ? splitSetting(provider, setting) : null;
  const openConversation = () => {
    setTools(false);
    setDialog({kind: 'conversation', roomId: room.id});
  };

  return (
    <div className="kp-app">
      <header className="kp-header">
        <button type="button" className="kp-icon" aria-label="開啟專案與對話" onClick={() => setSidebar(true)}>
          <Menu size={22} />
        </button>
        {room ? (
          // The model and its full effort come first; the project shows only when it fits, the title may be cut.
          <button type="button" className="kp-heading kp-room-trigger" aria-label={['對話設定', room.title,
            settingLabel(provider, setting) || PROVIDER_NAME[provider] || '歷史對話', project?.name].filter(Boolean).join('，')} aria-haspopup="dialog"
            onClick={openConversation}>
            <span className="kp-title-line">
              <span className="kp-title">{room.title}</span>
              <ChevronDown size={15} aria-hidden="true" />
            </span>
            <span className="kp-head-meta">
              <span className="kp-head-setting">
                {shownSetting ? (
                  <>
                    <span className="kp-head-model">{modelName(shownSetting.base)}</span>
                    <span className="kp-head-effort">· {effortLabel(shownSetting.level).split('（')[0]}</span>
                  </>
                ) : (
                  <span className="kp-head-model">
                    {`${PROVIDER_NAME[provider] ?? '手機核心'} · ${provider === 'legacy' ? '歷史對話' : coreLabel(core)}`}
                  </span>
                )}
              </span>
              {project && <span className="kp-head-project">{project.name}</span>}
            </span>
          </button>
        ) : (
          <div className="kp-heading kp-heading-static">
            <div className="kp-title">{project?.name ?? 'K 執行中樞'}</div>
            <div className="kp-subtitle">手機端</div>
          </div>
        )}
        <PlaceButton onClick={() => {
          setTools(false);
          setPlace(true);
        }} />
      </header>

      {loadError && (
        <div className="kp-banner" role="alert">
          無法讀取手機資料：{loadError}
          <button type="button" className="kp-link" onClick={refresh}>
            重新讀取
          </button>
        </div>
      )}

      {readNotice && (
        <div className="kp-banner kp-read-result" role="status">
          {readNotice}
          <button type="button" className="kp-icon kp-small" aria-label="關閉核對結果" onClick={() => setReadNotice('')}>
            <X size={16} />
          </button>
        </div>
      )}

      {actionError && (
        <div className="kp-banner" role="alert">
          {actionError}
          <button type="button" className="kp-icon kp-small" aria-label="關閉提示" onClick={() => setActionError('')}>
            <X size={16} />
          </button>
        </div>
      )}

      {room ? (
        <>
          <Conversation runs={roomRuns(runs, room.id)} roomKey={room.id} />
          <div className="kp-bottom">
            {roomErrors[room.id] && (
              <div className="kp-notice kp-notice-error" role="alert">
                <span>{roomErrors[room.id]}</span>
                <button type="button" className="kp-icon kp-small" aria-label="關閉提示" onClick={() => clearRoomError(room.id)}>
                  <X size={16} />
                </button>
              </div>
            )}
            {forcible && (
              <div className="kp-notice kp-notice-warn" role="status">
                <span>這項工作無法正常停止，App 仍持有它的程序。</span>
                <button
                  type="button"
                  className="kp-button"
                  onClick={() => setDialog({kind: 'forceStop', roomId: forcible.roomId, runId: forcible.id})}
                >
                  強制結束…
                </button>
              </div>
            )}
            {roomPending && (
              <div className="kp-notice kp-notice-warn" role="status">
                <span>
                  送出結果未確認；沒有自動重送。
                  <span className="kp-quote">
                    {roomPending.kind === 'message' ? roomPending.text : TOOL_NAME[roomPending.kind] ?? roomPending.kind}
                  </span>
                </span>
                <button type="button" className="kp-button" onClick={refresh}>
                  核對原要求
                </button>
              </div>
            )}
            {provider === 'legacy' ? (
              <div className="kp-notice">這個對話使用舊版 App 核心。請另開手機對話使用 Termux。</div>
            ) : core.status === 'unavailable' || (!setting.model && core.status !== 'ready') ? (
              <CoreNotice core={core} onCheck={() => checkModels(provider)} onPermissions={permissions} />
            ) : !setting.model && (
              <div className="kp-notice kp-notice-warn" role="status">
                <span>這個對話還沒選擇模型，選好後才能送出。</span>
                <button type="button" className="kp-button" onClick={openConversation}>選擇模型</button>
              </div>
            )}
            {draft?.text && !draft.saved && (
              <div className="kp-notice kp-notice-warn" role="status">
                草稿無法存到手機，離開 App 後可能無法復原。
              </div>
            )}
            <Composer
              voice={voice}
              key={room.id}
              draft={draft?.text ?? ''}
              onDraft={text => setDraft(room.id, text)}
              canSend={canUseModel && !running && !roomPending}
              running={running}
              onSend={text => start(room.id, text)}
              permissions={toolsForMessage.room === room.id ? toolsForMessage : {}}
              update={patch => setToolsForMessage(prev => ({...prev, room: room.id, ...patch}))}
              onStop={stop}
              tools={tools}
              setTools={setTools}
              onFiles={() => {
                setTools(false);
                setFiles({projectId: room.projectId, name: null});
              }}
            />
          </div>
        </>
      ) : (
        <div className="kp-empty">
          {project ? (
            <>
              <p>目前沒有對話。{archived.length > 0 && '已封存的對話可以從左上角的側欄移回。'}</p>
              <button type="button" className="kp-button kp-primary" onClick={() => newRoom(project.id)}>
                新對話
              </button>
            </>
          ) : (
            <>
              <p>{archivedCount ? '所有專案都已收起，可以從「已封存」還原。'
                : hasTrash ? '可從「已封存」裡的回收筒復原專案。' : '還沒有手機專案。'}</p>
              {(archivedCount > 0 || hasTrash) && <button type="button" className="kp-button"
                aria-label={`已封存（${archivedCount}）`} onClick={() => setDialog({kind: 'archive'})}>
                {archivedCount ? `已封存（${archivedCount}）` : '已封存'}
              </button>}
              <button type="button" className="kp-button kp-primary" onClick={() => setDialog({kind: 'project'})}>
                新增專案
              </button>
            </>
          )}
        </div>
      )}

      {sidebar && (
        <Sidebar
          projects={projects}
          rooms={rooms}
          archivedCount={archivedCount}
          hasTrash={hasTrash}
          runs={runs}
          currentRoomId={room?.id}
          currentProjectId={projectId}
          onClose={() => setSidebar(false)}
          onRoom={id => {
            selectRoom(id);
            setSidebar(false);
          }}
          onNewRoom={newRoom}
          onNewProject={() => setDialog({kind: 'project'})}
          onManageProject={id => setDialog({kind: 'manageProject', manageId: id})}
          onManage={id => setDialog({kind: 'menu', roomId: id})}
          onArchive={() => setDialog({kind: 'archive'})}
          onStatus={() => setPanel(true)}
        />
      )}

      {visibleFiles && (
        <ProjectFiles
          key={files.projectId}
          bridge={bridge}
          projectId={files.projectId}
          projectName={projects.find(p => p.id === files.projectId)?.name ?? ''}
          name={files.name}
          revision={snap}
          onView={name => setFiles({...files, name})}
          onClose={() => setFiles(null)}
        />
      )}

      {panel && (
        <StatusPanel core={core} provider={provider} model={setting.model && [setting.model, setting.effort && effortLabel(setting.effort)].filter(Boolean).join(' · ')} onClose={() => setPanel(false)}
          onCheck={() => checkModels(provider)} onPermissions={permissions} screenTools={snap.screenTools}
          onAccessibility={() => {if (!bridge.openAccessibility()) setActionError('請在 Android 無障礙設定開啟 K 手機畫面工具。');}} />
      )}

      {placeSheet}

      {(shown?.kind === 'project' || shown?.kind === 'room') && (
        <SetupSheet key={shown.kind + (shown.projectId ?? '')}
          kind={shown.kind}
          projects={projects}
          projectId={shown.projectId}
          initial={shown.initial}
          like={room}
          cores={snap.cores}
          error={shown.error}
          onCancel={closeDialog}
          onCheck={checkInDialog}
          onPermissions={permissions}
          onSubmit={(name, provider, value, target) =>
            shown.kind === 'project' ? createProject(name, provider, value) : createRoom(target, provider, name, value)}
        />
      )}
      {shown?.kind === 'manageProject' && (
        <ProjectMenu Sheet={RoomSheet} project={displayProject} place={projectPlace(projects, managed)}
          roomCount={projectRooms.length} archivedCount={projectRooms.filter(r => r.archived).length}
          lock={projectLock} error={shown.error || loadError} onRefresh={reread} onClose={closeDialog}
          onRename={() => setDialog({kind: 'renameProject', manageId: managed.id, parent: {...shown, error: ''}})}
          onPin={() => {
            if (projectAction('updateProject', managed, {pinned: !managed.pinned}, p => p.pinned !== managed.pinned))
              setDialog(null);
          }}
          onMove={position => projectAction('moveProject', managed, {position},
            (p, list) => projectPlace(list, p).position === position)}
          onArchive={() => hideProject(false)}
          onDelete={() => setDialog({kind: 'deleteProject', manageId: managed.id, parent: {...shown, error: ''}})}
        />
      )}
      {shown?.kind === 'renameProject' && (
        <RenameDialog item="專案" initial={managed.name} error={loadError || shown.error} onRefresh={reread} onCancel={closeDialog}
          onSubmit={name => {
            if (name === managed.name || projectAction('updateProject', managed, {name}, p => p.name === name))
              setDialog(null);
          }} />
      )}
      {shown?.kind === 'deleteProject' && (
        <ProjectDelete Sheet={RoomSheet} project={displayProject} roomCount={projectRooms.length} lock={projectLock}
          error={shown.error || loadError} onRefresh={reread} onClose={closeDialog} onConfirm={() => hideProject(true)} />
      )}
      {shown?.kind === 'menu' && (
        <RoomMenu
          room={dialogRoom}
          projectName={projects.find(p => p.id === dialogRoom.projectId)?.name ?? ''}
          place={roomPlace(rooms, dialogRoom.id)}
          lock={roomLock(runs, pending, dialogRoom.id)}
          error={shown.error}
          onClose={closeDialog}
          onRename={() => setDialog({kind: 'rename', roomId: dialogRoom.id, parent: {...shown, error: ''}})}
          onSetting={() => setDialog({kind: 'model', roomId: dialogRoom.id, parent: {...shown, error: ''}})}
          onPin={() => pinRoom(dialogRoom)}
          onMove={(position, params) => moveRoom(dialogRoom, position, params)}
          onArchive={() => archiveRoom(dialogRoom)}
        />
      )}
      {shown?.kind === 'rename' && (
        <RenameDialog initial={dialogRoom.title} error={shown.error} onCancel={closeDialog}
          onSubmit={title => renameRoom(dialogRoom, title)} />
      )}
      {(shown?.kind === 'model' || shown?.kind === 'conversation') && (
        <ModelSheet key={shown.kind + dialogRoom.id}
          room={dialogRoom}
          projectName={projects.find(p => p.id === dialogRoom.projectId)?.name ?? ''}
          initialSetting={shown.selection}
          onManage={shown.kind === 'conversation'
            ? selection => setDialog({kind: 'menu', roomId: dialogRoom.id, parent: {...shown, selection, error: ''}})
            : null}
          core={snap.cores[dialogRoom.provider] ?? {}}
          lock={roomLock(runs, pending, dialogRoom.id)}
          error={shown.error}
          onCancel={closeDialog}
          onCheck={checkInDialog}
          onPermissions={permissions}
          onSubmit={value => saveSetting(dialogRoom, value)}
        />
      )}
      {shown?.kind === 'archive' && (
        <ArchiveManager Sheet={RoomSheet} detail={archiveDetail} previous={shown.previous}
          rooms={archived}
          projects={allProjects.map(p => ({...p, roomCount: snap.rooms.filter(r => r.projectId === p.id).length}))}
          drafts={drafts}
          locked={id => readLock || roomLock(runs, pending, id)}
          onRefresh={reread}
          error={shown.error || loadError}
          notice={shown.notice}
          onClose={closeDialog}
          onRestore={restoreRoom}
          onRestoreProject={p => bringBack(p, false)}
          onRecover={p => bringBack(p, true)}
          onDeleteProject={(p, previous) => setDialog({kind: 'deleteProject', manageId: p.id, fromArchive: true, parent: {kind: 'archive', previous}})}
          onBatch={(selection, query) => {
            const ids = selection.map(r => r.id);
            setDialog({kind: 'batchDelete', batchIds: ids, parent: {kind: 'archive', previous: {ids, query}}});
          }}
          onDelete={(target, previous) => setDialog({kind: 'delete', roomId: target.id, parent: {kind: 'archive', previous}})}
        />
      )}
      {shown?.kind === 'batchDelete' && (
        <BatchDelete Sheet={RoomSheet} rooms={batch} allRooms={archived} projects={projects} drafts={drafts}
          detail={archiveDetail} lock={batchLock} error={shown.error || loadError} onClose={closeDialog}
          onRefresh={reread}
          onConfirm={() => deleteSelection(batch, true)} />
      )}
      {shown?.kind === 'delete' && (
        <DeleteDialog
          room={dialogRoom}
          projectName={projectLabel(projects, projects.find(p => p.id === dialogRoom.projectId))}
          detail={archiveDetail(archived, dialogRoom, drafts)}
          onRefresh={reread}
          messageCount={roomRuns(runs, dialogRoom.id).filter(run => run.kind === 'message').length}
          lock={roomLock(runs, pending, dialogRoom.id)}
          error={shown.error || loadError}
          onCancel={closeDialog}
          onConfirm={() => deleteSelection([dialogRoom], false)}
        />
      )}
      {shown?.kind === 'forceStop' && (
        <ForceStopDialog
          target={room?.id === shown.roomId ? forceTarget(runs, shown.roomId, shown.runId) : null}
          onCancel={closeDialog}
          onConfirm={forceStop}
        />
      )}
    </div>
  );
}

// Second confirmation for a forced end. Focus starts on 取消, so Enter, back, a tap outside or 取消 all
// cancel. If the run stops needing it while open (it ended, or the app no longer owns it), only 關閉 is left.
function ForceStopDialog({target, onCancel, onConfirm}) {
  const cancel = useRef(null);
  useEffect(() => cancel.current?.focus(), []);
  return (
    <div className="kp-layer kp-layer-center" onClick={onCancel}>
      <div
        className="kp-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="kp-force-title"
        aria-describedby="kp-force-body"
        onClick={event => event.stopPropagation()}
      >
        <h2 id="kp-force-title">強制結束這項工作？</h2>
        <p id="kp-force-body">
          {target
            ? '會要求強制結束 App 為這項工作啟動的程序。須等 Android 確認程序退出；已做的動作不會復原，工作的實際結果仍可能無法確認。'
            : '這項工作的狀態已改變，目前不需要或無法強制結束。'}
        </p>
        <div className="kp-row kp-end">
          <button ref={cancel} type="button" className="kp-button" onClick={onCancel}>
            {target ? '取消' : '關閉'}
          </button>
          {target && (
            <button type="button" className="kp-button kp-danger" onClick={() => onConfirm(target)}>
              強制結束
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function Conversation({runs, roomKey}) {
  const scroller = useRef(null);
  const nearBottom = useRef(true);
  const last = runs.at(-1);
  // Follow new output only when the reader is already at the bottom; a room change jumps to the end.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && nearBottom.current) el.scrollTop = el.scrollHeight;
  }, [runs.length, last?.output, last?.status]);
  useLayoutEffect(() => {
    nearBottom.current = true;
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [roomKey]);
  return (
    <main
      className="kp-messages"
      ref={scroller}
      onScroll={event => {
        const el = event.currentTarget;
        nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
      }}
    >
      {runs.length === 0 && <p className="kp-faint">還沒有訊息。</p>}
      {runs.map(run => (run.kind === 'message' ? <MessageRun key={run.id} run={run} /> : <ToolRun key={run.id} run={run} />))}
    </main>
  );
}

const markdownComponents = {
  // The page never navigates; links stay readable text and remote images are not loaded.
  a: ({children, href}) => (
    <span className="kp-linktext" title={href}>
      {children}
    </span>
  ),
  img: ({alt}) => <span className="kp-faint">［圖片：{alt || '未命名'}］</span>
};

// Each snapshot brings new run objects; re-render (and re-parse Markdown) only when the shown fields change.
const sameRun = (a, b) =>
  a.run.text === b.run.text &&
  a.run.status === b.run.status &&
  a.run.output === b.run.output &&
  a.run.error === b.run.error &&
  a.run.toolNotice === b.run.toolNotice &&
  a.run.exitCode === b.run.exitCode &&
  a.run.canStop === b.run.canStop;

function MessageCopy({text, mine = false}) {
  const [feedback, setFeedback] = useState('');
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(''), 2000);
    return () => clearTimeout(timer);
  }, [feedback]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setFeedback('已複製');
    } catch {
      setFeedback('複製失敗，請重試');
    }
  }
  return (
    <button type="button" className="kp-copy" onClick={copy}
      aria-label={mine ? '複製我的發言' : '複製 AI 回覆'}>
      {feedback === '已複製' ? <Check size={16} /> : <Copy size={16} />}
      <span aria-live="polite">{feedback || '複製'}</span>
    </button>
  );
}

const MessageRun = React.memo(function MessageRun({run}) {
  const status = runStatusText(run);
  return (
    <div className="kp-turn">
      <div className="kp-user">{run.text}</div>
      {run.text && <MessageCopy text={run.text} mine />}
      {run.output ? (
        <div className="kp-reply">
          <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
            {run.output}
          </ReactMarkdown>
        </div>
      ) : null}
      {run.output && <MessageCopy text={run.output} />}
      {status && <div className={`kp-status kp-status-${run.status}`}>{status}</div>}
      {run.toolNotice && <div className="kp-status">{run.toolNotice}</div>}
    </div>
  );
}, sameRun);

const ToolRun = React.memo(function ToolRun({run}) {
  const [open, setOpen] = useState(true);
  const ended = run.status !== 'running' && run.status !== 'stopping';
  return (
    <div className="kp-tool">
      <button type="button" className="kp-tool-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
        <span>
          {TOOL_NAME[run.kind] ?? run.kind} · {statusWord(run)}
          {ended ? ` · ${exitCodeText(run)}` : ''}
        </span>
      </button>
      {run.kind === 'rootCheck' && ended && (
        <div className="kp-tool-verdict">{rootConfirmed(run) ? '已取得 root（UID 0）。' : '這次沒有確認取得 root。'}</div>
      )}
      {run.error && <div className="kp-tool-error">{run.error}</div>}
      {open && <pre className="kp-output">{run.output || (ended ? '（沒有輸出）' : '')}</pre>}
    </div>
  );
}, sameRun);

// One line in a capsule: tools, the message and send or stop. The model is chosen from the header (對話設定).
function Composer({voice, permissions, update, draft, onDraft, canSend, running, onSend, onStop, tools, setTools, onFiles}) {
  const area = useRef(null);
  const {allowFiles=false, allowScreen=false, allowCapture=false, allowCommands=false} = permissions;
  const incomplete = draft.includes(speechGap);
  canSend = canSend && !incomplete;
  const control = running ? stopControl(running) : null;
  // Grows with the text; the CSS max-height (about four lines) caps it and the rest scrolls.
  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    let width;
    function size() {
      if (width === el.clientWidth) return;
      width = el.clientWidth;
      el.style.height = '48px';
      if (draft) el.style.height = el.scrollHeight + 'px';
    }
    size();
    const observer = new ResizeObserver(size);
    observer.observe(el);
    return () => observer.disconnect();
  }, [draft, !!voice.state]);
  const send = () => {
    const text = draft.trim();
    if (!text || !canSend) return;
    const accepted = onSend(text);
    setTools(false);
    if (accepted) onDraft('');
  };
  const choose = bundled => {
    voice.choose(bundled);
    storageSet('k-phone-dictation', bundled ? 'x-asr' : 'android');
    setTools(false);
  };
  const recording = voice.state === 'recording';
  const source = voice.bundled ? 'X-ASR 離線' : 'Android 離線';
  if (voice.state) return (
    <div className="kp-composer kp-listening">
      <button type="button" className="kp-icon" aria-label="取消聽寫" onClick={voice.cancel}><X size={21} /></button>
      <span role="status">{source} · {recording ? '錄音中' : voice.state === 'starting' ? '準備中' : '辨識中'}</span>
      {recording && <>
        <button type="button" className="kp-send kp-record-end" aria-label="停止聽寫並填入草稿" onClick={() => voice.stop(false)}>
          <Square size={16} fill="currentColor" />
        </button>
        <button type="button" className="kp-send" aria-label="停止聽寫並送出" disabled={!canSend} onClick={() => voice.stop(true)}>
          <ArrowUp size={20} />
        </button>
      </>}
    </div>
  );
  return (
    <>
    {(allowFiles || allowScreen || allowCommands) && <div className="kp-notice" role="status">
      本次允許：{[allowFiles && '專案文字檔', allowScreen && '手機畫面', allowCapture && '截圖', allowCommands && '指令'].filter(Boolean).join('、')}。送出後清除。
    </div>}
    {incomplete && <div role="status" className="kp-notice kp-notice-warn">
      已保留前後文。請補上或刪除「{speechGap}」再送出。
    </div>}
    {voice.issue && <div role="status" className="kp-notice kp-notice-warn kp-voice-error">
      {voice.issue.message}
      {voice.issue.audio && <button type="button" disabled={voice.busy} onClick={() => voice.begin(true)}>
        {voice.issue.bundled ? 'X-ASR 離線' : 'Android 離線'}重新辨識
      </button>}
      <button type="button" onClick={voice.dismiss}>{voice.issue.audio ? '捨棄錄音' : '關閉'}</button>
    </div>}
    <div className="kp-composer">
      <div className="kp-tools-anchor">
        <button
          type="button"
          className="kp-icon"
          aria-label="手機工具"
          aria-expanded={tools}
          onClick={() => setTools(!tools)}
        >
          <Plus size={22} />
        </button>
        {tools && <div className="kp-scrim-clear" onClick={() => setTools(false)} />}
        {tools && (
          <div className="kp-menu" role="menu">
            <button type="button" role="menuitem" onClick={onFiles}>
              <FolderOpen size={18} /> 專案檔案
            </button>
            <button type="button" role="menuitemcheckbox" aria-checked={allowFiles} onClick={() => {update({allowFiles: !allowFiles}); setTools(false);}}>
              {allowFiles ? '✓ ' : ''}本次允許 AI 讀取及新建專案文字檔
            </button>
            <button type="button" role="menuitemcheckbox" aria-checked={allowScreen} onClick={() => {update({allowScreen: !allowScreen, allowCapture: false}); setTools(false);}}>
              {allowScreen ? '✓ ' : ''}本次允許 AI 讀取及操作手機畫面
            </button>
            <button type="button" role="menuitemcheckbox" disabled={!allowScreen} aria-checked={allowCapture} onClick={() => {update({allowCapture: !allowCapture}); setTools(false);}}>
              {allowCapture ? '✓ ' : ''}本次允許單一 App 截圖傳給模型{!allowScreen && '（先選手機畫面）'}
            </button>
            <button type="button" role="menuitemcheckbox" aria-checked={allowCommands} onClick={() => {update({allowCommands: !allowCommands}); setTools(false);}}>
              {allowCommands ? '✓ ' : ''}本次允許手機指令（進階逐次核准）
            </button>
            <button type="button" role="menuitemradio" aria-checked={voice.bundled} onClick={() => choose(true)}>
              <Mic size={18} /> X-ASR 離線聽寫 {voice.bundled && <Check size={16} />}
            </button>
            <button type="button" role="menuitemradio" aria-checked={!voice.bundled} onClick={() => choose(false)}>
              <Mic size={18} /> Android 離線聽寫 {!voice.bundled && <Check size={16} />}
            </button>
          </div>
        )}
      </div>
      <textarea
        ref={area}
        className="kp-input"
        rows={1}
        value={draft}
        placeholder="交辦工作…"
        aria-label="訊息"
        onChange={event => onDraft(event.target.value)}
      />
      <button type="button" className="kp-icon" aria-label={source + '聽寫'}
        disabled={voice.busy || !!voice.issue?.audio} onClick={() => voice.begin()}>
        <Mic size={21} />
      </button>
      {running ? (
        <button
          type="button"
          className="kp-send kp-stop"
          aria-label={control.label}
          disabled={control.disabled}
          onClick={() => onStop(running)}
        >
          <Square size={16} fill="currentColor" />
        </button>
      ) : (
        <button type="button" className="kp-send" aria-label="送出" disabled={!canSend || !draft.trim()} onClick={send}>
          <ArrowUp size={20} />
        </button>
      )}
    </div>
    </>
  );
}

// 工作位置 in the header. The visible pill is 32px; the button around it keeps a 48px touch area.
function PlaceButton({onClick}) {
  return (
    <button type="button" className="kp-place" aria-label="工作位置，目前在手機" aria-haspopup="dialog" onClick={onClick}>
      <span className="kp-place-pill">
        手機
        <ChevronDown size={15} aria-hidden="true" />
      </span>
    </button>
  );
}

// 手機 is where this page works. 電腦 belongs to the Android app: this page only calls openComputer.
function PlaceSheet({onClose, onComputer}) {
  return (
    <RoomSheet title="工作位置" onClose={onClose}>
      <div className="kp-places">
        <button type="button" className="kp-place-option" aria-current="true" onClick={onClose}>
          <Smartphone size={22} aria-hidden="true" />
          <span className="kp-place-text">
            <strong>手機</strong>
            <small>在這支手機上工作</small>
          </span>
          <Check size={20} role="img" aria-label="目前位置" />
        </button>
        <button type="button" className="kp-place-option" onClick={onComputer}>
          <Monitor size={22} aria-hidden="true" />
          <span className="kp-place-text">
            <strong>電腦</strong>
            <small>連到電腦上的 K</small>
          </span>
          <ChevronRight size={18} aria-hidden="true" />
        </button>
      </div>
      <p className="kp-hint">切換不會取消已交辦的工作。草稿和附件留在原處。通話、聽寫或上傳可能中斷。允許通知後，在手機模式也能收到電腦 K 的通知。</p>
    </RoomSheet>
  );
}

function Sidebar({
  projects, rooms, archivedCount, hasTrash, runs, currentRoomId, currentProjectId,
  onClose, onRoom, onNewRoom, onNewProject, onManageProject, onManage, onArchive, onStatus
}) {
  const [collapsed, setCollapsed] = useState(() => new Set());
  const busyRooms = new Map();
  for (const run of runs) if (holdsRoom(run)) busyRooms.set(run.roomId, run.status === 'unknown' ? '待確認' : '執行中');
  return (
    <div className="kp-layer" onClick={onClose}>
      <nav className="kp-sidebar" aria-label="專案與對話" onClick={event => event.stopPropagation()}>
        <div className="kp-side-head">
          <div>
            <div className="kp-brand">K 執行中樞</div>
            <div className="kp-faint">手機端</div>
          </div>
          <button type="button" className="kp-icon" aria-label="關閉側欄" onClick={onClose}>
            <X size={20} />
          </button>
        </div>
        <button
          type="button"
          className="kp-button kp-wide"
          disabled={!currentProjectId}
          onClick={() => currentProjectId && onNewRoom(currentProjectId)}
        >
          <MessageSquarePlus size={18} /> 新對話
        </button>
        <div className="kp-side-section">
          <span>專案</span>
          <button type="button" className="kp-icon" aria-label="新增專案" onClick={onNewProject}>
            <Plus size={18} />
          </button>
        </div>
        {projects.length === 0 && <p className="kp-faint kp-pad">{archivedCount ? '可從下方「已封存」還原專案。'
          : hasTrash ? '可從「已封存」裡的回收筒復原專案。' : '還沒有手機專案。'}</p>}
        <ul className="kp-tree">
          {projects.map(project => {
            const closed = collapsed.has(project.id);
            const label = projectLabel(projects, project);
            const own = rooms.filter(room => room.projectId === project.id);
            return (
              <li key={project.id}>
                <div className={`kp-project${project.id === currentProjectId ? ' kp-current-project' : ''}`}>
                  <button
                    type="button"
                    className="kp-project-name"
                    aria-expanded={!closed}
                    onClick={() =>
                      setCollapsed(set => {
                        const next = new Set(set);
                        if (closed) next.delete(project.id);
                        else next.add(project.id);
                        return next;
                      })
                    }
                  >
                    {closed ? <ChevronRight size={16} /> : <ChevronDown size={16} />}
                    {project.pinned && <Pin size={14} role="img" aria-label="已釘選" />}
                    <span>{label}</span>
                  </button>
                  <button type="button" className="kp-icon" aria-label={`管理專案 ${label}`}
                    onClick={() => onManageProject(project.id)}>
                    <Ellipsis size={20} />
                  </button>
                  <button
                    type="button"
                    className="kp-icon"
                    aria-label={`在 ${label} 新增對話`}
                    onClick={() => onNewRoom(project.id)}
                  >
                    <Plus size={16} />
                  </button>
                </div>
                {!closed && (
                  <ul>
                    {own.length === 0 && <li className="kp-faint kp-pad">沒有對話</li>}
                    {own.map(room => (
                      <li key={room.id} className="kp-room-row">
                        <button
                          type="button"
                          className={`kp-room${room.id === currentRoomId ? ' kp-selected' : ''}`}
                          aria-current={room.id === currentRoomId ? 'page' : undefined}
                          onClick={() => onRoom(room.id)}
                        >
                          {room.pinned && <Pin size={14} role="img" aria-label="已釘選" />}
                          <span className="kp-room-title">{room.title}</span>
                          {busyRooms.has(room.id) && <span className="kp-busy">{busyRooms.get(room.id)}</span>}
                        </button>
                        <button
                          type="button"
                          className="kp-icon"
                          aria-label={`管理對話 ${room.title}`}
                          onClick={() => onManage(room.id)}
                        >
                          <Ellipsis size={20} />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
        <div className="kp-side-foot">
          <button type="button" className="kp-side-link" aria-label={`已封存（${archivedCount}）`} onClick={onArchive}>
            <Archive size={18} aria-hidden="true" />
            <span>已封存</span>
            {archivedCount > 0 && <span className="kp-side-count">{archivedCount}</span>}
          </button>
          <button type="button" className="kp-side-link" onClick={onStatus}>
            <Info size={18} aria-hidden="true" />
            <span>手機端狀態與權限</span>
          </button>
        </div>
      </nav>
    </div>
  );
}

// Text files of one phone project. `revision` is the latest snapshot object, so k-phone-changed (throttled
// above) re-reads the view on screen; reading never sends work or raises that event itself.
function ProjectFiles({bridge, projectId, projectName, name, revision, onView, onClose}) {
  const [error, setError] = useState('');
  // Only a real tap opens the Android picker; the app checks navigator.userActivation again on its side.
  const pick = (event, open) => {
    if (event.isTrusted) setError(open() ? '' : '無法開啟 Android 的檔案選擇畫面。');
  };
  return (
    <div className="kp-layer kp-layer-bottom" onClick={onClose}>
      {/* On a low screen the sheet itself scrolls, so each view gets its own sheet and starts at the top. */}
      <section key={name ?? ''} className="kp-sheet kp-files" role="dialog" aria-modal="true" aria-label="專案檔案" onClick={event => event.stopPropagation()}>
        <div className="kp-sheet-head">
          {name && (
            <button type="button" className="kp-icon" aria-label="返回檔案清單" onClick={() => onView(null)}>
              <ArrowLeft size={20} />
            </button>
          )}
          <div className="kp-heading">
            <h2>{name ?? '專案檔案'}</h2>
            <div className="kp-subtitle">{projectName}</div>
          </div>
          <button type="button" className="kp-icon" aria-label="關閉專案檔案" onClick={onClose}>
            <X size={20} />
          </button>
        </div>
        {error && <div className="kp-notice kp-notice-error" role="alert">{error}</div>}
        {name ? (
          <FilePreview bridge={bridge} projectId={projectId} name={name} revision={revision}
            onExport={event => pick(event, () => bridge.exportProjectFile(projectId, name))} />
        ) : (
          <FileList bridge={bridge} projectId={projectId} revision={revision} onView={file => {setError(''); onView(file);}}
            onImport={event => pick(event, () => bridge.importProjectFile(projectId))} />
        )}
      </section>
    </div>
  );
}

function FileList({bridge, projectId, revision, onView, onImport}) {
  const [{files, error}, setState] = useState({});
  // A failed re-read keeps the list already on screen and says so.
  useEffect(() => {
    const next = listProjectFiles(bridge, projectId);
    setState(old => ({files: next.files ?? old.files, error: next.error}));
  }, [bridge, projectId, revision]);
  return (
    <>
      {error && <div className="kp-notice kp-notice-error" role="alert">無法讀取檔案清單：{error}</div>}
      <ul className="kp-file-list">
        {files?.length === 0 && <li className="kp-faint">目前沒有可檢視的文字檔。</li>}
        {files?.map(file => (
          <li key={file.name}>
            <button type="button" className="kp-file" onClick={() => onView(file.name)}>
              <FileText size={18} />
              <span className="kp-file-name">{file.name}</span>
              <span className="kp-file-size">{fileSize(file.bytes)}</span>
              <ChevronRight size={16} />
            </button>
          </li>
        ))}
      </ul>
      <div className="kp-file-note">
        <p>僅複製到這個手機專案，匯入時不會自動上傳。每則訊息須在「＋」允許專案文字檔，AI 才能讀取或新建。</p>
        <p className="kp-faint">支援 UTF-8 的 .txt、.md、.csv、.json，每檔最多 32 KiB，同名檔不覆蓋。</p>
      </div>
      <div className="kp-file-actions">
        <button type="button" className="kp-button kp-primary" onClick={onImport}>
          <Upload size={18} /> 從手機匯入檔案
        </button>
      </div>
    </>
  );
}

// The raw text only: never rendered as Markdown or HTML, so nothing in a file can run or load.
function FilePreview({bridge, projectId, name, revision, onExport}) {
  const [{file, error}, setState] = useState({});
  useEffect(() => {
    const next = readProjectFile(bridge, projectId, name);
    setState(old => ({file: next.file ?? old.file, error: next.error}));
  }, [bridge, projectId, name, revision]);
  return (
    <>
      {error && (
        <div className="kp-notice kp-notice-error" role="alert">
          無法讀取這個檔案：{error}{file ? '下方是先前讀到的內容。' : ''}
        </div>
      )}
      {file && <pre className="kp-file-text">{file.text || '（空白檔案）'}</pre>}
      <div className="kp-file-note">
        <p className="kp-faint">{file ? `${fileSize(file.bytes)} · ` : ''}原始文字，僅供檢視</p>
      </div>
      <div className="kp-file-actions">
        <button type="button" className="kp-button kp-primary" disabled={!file || Boolean(error)} onClick={onExport}>
          <Download size={18} /> 另存到手機…
        </button>
      </div>
    </>
  );
}

function StatusPanel({core, provider, model, screenTools, onClose, onCheck, onPermissions, onAccessibility}) {
  return (
    <div className="kp-layer kp-layer-bottom" onClick={onClose}>
      <section className="kp-sheet" role="dialog" aria-modal="true" aria-label="手機端狀態與權限" onClick={event => event.stopPropagation()}>
        <div className="kp-sheet-head">
          <h2>手機端狀態與權限</h2>
          <button type="button" className="kp-icon" aria-label="關閉" onClick={onClose}><X size={20} /></button>
        </div>
        <dl className="kp-facts">
          <dt>核心</dt><dd>{PROVIDER_NAME[provider] ?? '尚未選擇'}{model ? ' · ' + model : ''}</dd>
          <dt>登入</dt><dd>請在手機 Termux 裡登入 GPT 或 Gemini 的官方工具。這裡無法確認登入帳號。只授權信任的 App 在 Termux 執行指令。</dd>
          <dt>畫面工具</dt><dd>{screenTools ? '已連接。' : '尚未連接。一般聊天不需要開啟。'}每則訊息須在「＋」允許手機畫面工具。另行勾選才允許截圖。可查找與操作一般 App、開啟快捷設定。畫面文字和視窗截圖會傳給本次模型。銀行與身分驗證請自行操作，勿授權分享敏感資料。回到 K 可停止工作。</dd>
          <dt>手機指令</dt><dd>基本診斷可直接執行。進階指令由你逐次核准。可用 Termux 的權限讀寫或刪除檔案、連網，結果會傳給本次模型。</dd>
          {core.detail && <><dt>連線</dt><dd>{coreNotice(core)}</dd></>}
        </dl>
        {screenTools === false && <button type="button" className="kp-button" onClick={onAccessibility}>開啟無障礙設定</button>}
        {provider && provider !== 'legacy' && !missingTermux(core) && <button type="button" className="kp-button" onClick={core.permissionNeeded ? onPermissions : onCheck}>
          {core.permissionNeeded ? '開啟 App 權限' : '重新讀取型號'}
        </button>}
      </section>
    </div>
  );
}

const missingTermux = core => core.status === 'unavailable' && core.detail?.includes('Termux 的 RUN_COMMAND 服務');

function CoreNotice({core, onCheck, onPermissions}) {
  return (
    <div className="kp-notice" role="status">
      <span>{coreNotice(core)}</span>
      {missingTermux(core) ? (
        <span>請先在手機安裝並啟用 Termux，設定好模型工具後再回來。仍可整理專案和對話。</span>
      ) : core.permissionNeeded ? (
        <button type="button" className="kp-button" onClick={onPermissions}>開啟 App 權限</button>
      ) : (
        <button type="button" className="kp-button" onClick={onCheck}>讀取型號</button>
      )}
    </div>
  );
}

// The bottom sheet used by the room menus and forms. With onSubmit it is a form.
function RoomSheet({title, subtitle, error, onClose, onSubmit, onRefresh, footer, children}) {
  const Tag = onSubmit ? 'form' : 'section';
  const alert = useRef(null);
  const sheet = useRef(null);
  useLayoutEffect(() => {
    if (!sheet.current?.contains(document.activeElement)) sheet.current?.focus({preventScroll: true});
  }, []);
  // On a low screen the sheet may be scrolled down to the button that failed.
  // WebView may return a Promise from scrollIntoView. React expects only a cleanup function.
  useEffect(() => {
    alert.current?.scrollIntoView({block: 'nearest'});
  }, [error]);
  return (
    <div className="kp-layer kp-layer-bottom" onClick={onClose}>
      <Tag
        ref={sheet} tabIndex={-1}
        className={`kp-sheet kp-room-sheet${footer !== undefined ? ' kp-split-sheet' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={event => event.stopPropagation()}
        onSubmit={onSubmit && (event => {
          event.preventDefault();
          onSubmit();
        })}
      >
        <div className={footer !== undefined ? 'kp-sheet-scroll' : 'kp-sheet-contents'}>
        <div className="kp-sheet-head">
          <div className="kp-heading">
            <h2>{title}</h2>
            {subtitle && <div className="kp-subtitle">{subtitle}</div>}
          </div>
          <button type="button" className="kp-icon" aria-label="關閉" onClick={onClose}><X size={20} /></button>
        </div>
        {error && <div ref={alert} className="kp-notice kp-notice-error" role="alert">
          {error}
          {onRefresh && <button className="kp-button" type="button" onClick={onRefresh}>重新讀取</button>}
        </div>}
        {children}
        </div>
        {footer}
      </Tag>
    </div>
  );
}

function Select({label, value, disabled, onChange, children}) {
  return (
    <span className="kp-select">
      <select aria-label={label} value={value} disabled={disabled} onChange={event => onChange(event.target.value)}>
        {children}
      </select>
      <ChevronDown size={18} aria-hidden="true" />
    </span>
  );
}

function SettingRow({label, children}) {
  return (
    <div className="kp-setting-row">
      <span>{label}</span>
      {children}
    </div>
  );
}

// Model and effort, only from what the phone core returned. A setting the catalog does not have (or that was not
// read yet) stays selected and is named as such; it is never swapped for another one.
function ModelFields({provider, core, setting, optional, disabled, onChange, onCheck, onPermissions}) {
  const choices = modelChoices(provider, core);
  const {base, level} = splitSetting(provider, setting);
  const row = choices.find(item => item.base === base);
  const missing = core.status === 'ready' ? '（目前目錄沒有）' : '';
  return (
    <>
      <SettingRow label="模型">
        <Select label="模型" value={base} disabled={disabled || (!choices.length && !(optional && base))}
          onChange={value => onChange(settingForModel(provider, choices, value, setting))}>
          {(optional || !base) && <option value="">{!choices.length && !base ? coreLabel(core) : optional ? '建立後再選' : '選擇模型'}</option>}
          {base && !row && <option value={base}>{modelName(base)}{missing}</option>}
          {choices.map(item => <option key={item.base} value={item.base}>{modelName(item.base)}</option>)}
        </Select>
      </SettingRow>
      <SettingRow label="推理程度">
        <Select label="推理程度" value={level} disabled={disabled || !row}
          onChange={value => onChange(findSetting(choices, base, value) ?? setting)}>
          {!base && <option value="">先選擇模型</option>}
          {base && !findSetting(choices, base, level) && <option value={level}>{effortLabel(level)}{missing}</option>}
          {row?.levels.map(item => <option key={item.level} value={item.level}>{effortLabel(item.level)}</option>)}
        </Select>
      </SettingRow>
      {core.status !== 'ready' && <CoreNotice core={core} onCheck={onCheck} onPermissions={onPermissions} />}
    </>
  );
}

// New project (with its first room) or new room. The room may be created before any model is read.
function SetupSheet({kind, projects, projectId, initial, like, cores, error, onCancel, onCheck, onPermissions, onSubmit}) {
  const [name, setName] = useState(() => (kind === 'project' ? '' : newRoomTitle()));
  const [chosen, setTarget] = useState(projectId);
  const target = projects.some(p => p.id === chosen) ? chosen : '';
  const [provider, setProvider] = useState(initial?.provider ?? 'gemini');
  // Keep the selection first shown, including a prefilled setting, across later catalog changes.
  const [picked, setPicked] = useState(() => {
    if (initial) return {[initial.provider]: initial.value};
    if (!like) return {};
    const value = roomSetting(like);
    return isListed(like.provider, modelChoices(like.provider, cores[like.provider]), value) ? {[like.provider]: value} : {};
  });
  const core = cores[provider] ?? {};
  const setting = picked[provider] ?? NO_SETTING;
  const unavailable = Boolean(setting.model) && !isListed(provider, modelChoices(provider, core), setting);
  const label = kind === 'project' ? '專案名稱' : '對話名稱';
  return (
    <RoomSheet
      title={kind === 'project' ? '新增手機專案' : '新對話'}
      error={error}
      onClose={onCancel}
      onSubmit={() => name.trim() && !unavailable && (kind === 'project' || target) && onSubmit(name.trim(), provider, setting, target)}
    >
      <div className="kp-fields">
        {kind === 'room' && (
          <SettingRow label="專案">
            <Select label="專案" value={target} onChange={setTarget}>
              {!target && <option value="" disabled>原專案已不在清單，請重新選擇</option>}
              {projects.map(item => <option key={item.id} value={item.id}>{projectLabel(projects, item)}</option>)}
            </Select>
          </SettingRow>
        )}
        <SettingRow label={label}>
          <input aria-label={label} value={name} maxLength={200} autoFocus={kind === 'project'}
            onChange={event => setName(event.target.value)} />
        </SettingRow>
        <SettingRow label="提供者">
          <div className="kp-segments" role="group" aria-label="提供者">
            {['gemini', 'gpt'].map(id => (
              <button key={id} type="button" aria-pressed={provider === id} onClick={() => setProvider(id)}>
                {PROVIDER_NAME[id]}
              </button>
            ))}
          </div>
        </SettingRow>
        <ModelFields provider={provider} core={core} setting={setting} optional
          onChange={value => setPicked({...picked, [provider]: value})}
          onCheck={() => onCheck(provider)} onPermissions={onPermissions} />
        {unavailable && <p className="kp-hint" role="status">目前無法確認選取的型號或推理程度。請重新選擇，或改用「建立後再選」。</p>}
      </div>
      <div className="kp-sheet-actions">
        <button type="button" className="kp-button" onClick={onCancel}>取消</button>
        <button type="submit" className="kp-button kp-primary" disabled={!name.trim() || unavailable || (kind === 'room' && !target)}>
          {kind === 'project' ? '建立專案' : '建立對話'}
        </button>
      </div>
    </RoomSheet>
  );
}

// The setting of an existing room. Nothing changes until 套用; the provider stays what it was.
// With onManage it is 對話設定 from the header: the full project and room name, and the way to 管理對話.
function ModelSheet({room, projectName, core, lock, error, onCancel, onCheck, onPermissions, onSubmit, onManage, initialSetting}) {
  const saved = roomSetting(room);
  const [setting, setSetting] = useState(initialSetting ?? saved);
  const legacy = room.provider === 'legacy';
  const changed = setting.model !== saved.model || setting.effort !== saved.effort;
  const ready = !legacy && changed && !lock && isListed(room.provider, modelChoices(room.provider, core), setting);
  return (
    <RoomSheet title={onManage ? '對話設定' : '模型與推理程度'} subtitle={onManage ? null : room.title} error={error}
      onClose={onCancel} onSubmit={legacy ? null : () => ready && onSubmit(setting)}>
      {onManage && (
        <p className="kp-path">
          {projectName && <><span>{projectName}</span><span className="kp-path-sep" aria-hidden="true"> / </span></>}
          <span>{room.title}</span>
        </p>
      )}
      <div className="kp-fields">
        <SettingRow label="提供者">
          <span className="kp-fixed">
            {PROVIDER_NAME[room.provider] ?? '舊版 App 核心'}<small>{legacy ? '歷史對話，沒有模型可選' : '建立後不能更換'}</small>
          </span>
        </SettingRow>
        {!legacy && (
          <ModelFields provider={room.provider} core={core} setting={setting} disabled={Boolean(lock)} onChange={setSetting}
            onCheck={() => onCheck(room.provider)} onPermissions={onPermissions} />
        )}
        {onManage && (
          <button type="button" className="kp-button kp-wide kp-manage" onClick={() => onManage(changed ? setting : undefined)}>
            <Ellipsis size={18} aria-hidden="true" /> 管理對話
            <ChevronRight size={18} aria-hidden="true" className="kp-push" />
          </button>
        )}
        {legacy ? null : lock ? (
          <div className="kp-notice kp-notice-warn" role="status">{lock}，現在不能更換。</div>
        ) : (
          <p className="kp-hint">套用後從下一則訊息開始使用，先前的對話內容不變。</p>
        )}
      </div>
      {legacy ? (
        <div className="kp-sheet-actions kp-sheet-actions-single">
          <button type="button" className="kp-button" onClick={onCancel}>關閉</button>
        </div>
      ) : (
        <div className="kp-sheet-actions">
          <button type="button" className="kp-button" onClick={onCancel}>取消</button>
          <button type="submit" className="kp-button kp-primary" disabled={!ready}>套用</button>
        </div>
      )}
    </RoomSheet>
  );
}

// Moving keeps the menu open so a room can go several places in a row.
function RoomMenu({room, projectName, place, lock, error, onClose, onRename, onSetting, onPin, onMove, onArchive}) {
  const {position, total} = place;
  const group = room.pinned ? '已釘選的對話' : '未釘選的對話';
  return (
    <RoomSheet title={room.title} error={error} onClose={onClose}
      subtitle={[projectName, settingLabel(room.provider, roomSetting(room)) || PROVIDER_NAME[room.provider]].filter(Boolean).join(' · ')}>
      <div className="kp-actions">
        <button type="button" className="kp-button" onClick={onPin}>
          {room.pinned ? <PinOff size={18} /> : <Pin size={18} />} {room.pinned ? '取消釘選' : '釘選'}
        </button>
        <button type="button" className="kp-button" onClick={onRename}><Pencil size={18} /> 重新命名</button>
        <button type="button" className="kp-button" disabled={position <= 1} onClick={() => onMove(position - 1, {direction: 'up'})}>
          <ArrowUp size={18} /> 上移
        </button>
        <button type="button" className="kp-button" disabled={position >= total} onClick={() => onMove(position + 1, {direction: 'down'})}>
          <ArrowDown size={18} /> 下移
        </button>
      </div>
      <SettingRow label="移到">
        <Select label="移到第幾位" value={String(position)} disabled={total < 2}
          onChange={value => onMove(Number(value), {position: Number(value)})}>
          {Array.from({length: total}, (_, index) => index + 1).map(n => (
            <option key={n} value={n}>
              第 {n} 位{n === position ? '（目前）' : n === 1 ? '（最前）' : n === total ? '（最後）' : ''}
            </option>
          ))}
        </Select>
      </SettingRow>
      <p className="kp-hint">同專案{group}共 {total} 個，可在這組內排序。已釘選的對話排在前面。</p>
      {room.provider !== 'legacy' && (
        <button type="button" className="kp-button kp-wide" onClick={onSetting}>
          <SlidersHorizontal size={18} /> 模型與推理程度…
        </button>
      )}
      <button type="button" className="kp-button kp-wide" disabled={Boolean(lock)} onClick={onArchive}>
        <Archive size={18} /> 封存對話
      </button>
      <p className="kp-hint">{lock ? `${lock}，現在不能封存。` : '封存後仍保留訊息與草稿，可從側欄「已封存」移回。'}</p>
    </RoomSheet>
  );
}

// Use the same order and draft indicator in both places, without exposing the text of archived conversations.
function archiveDetail(rooms, room, drafts) {
  const same = rooms.filter(r => r.title === room.title);
  const number = same.length > 1 ? `同名第 ${same.findIndex(r => r.id === room.id) + 1} 間` : '';
  const draft = drafts[room.id]?.text;
  return [number, draft ? `有未送出的草稿（${Array.from(draft).length} 字）` : ''].filter(Boolean).join(' · ');
}


// The second confirmation for a delete. Focus starts on 取消, like the forced end above.
function DeleteDialog({room, projectName, detail, messageCount, lock, error, onCancel, onConfirm, onRefresh}) {
  const {cancel, ready} = useDeleteConfirmation(Boolean(onRefresh));
  const issue = useRef(null);
  useLayoutEffect(() => { issue.current?.scrollIntoView({block: 'nearest'}); }, [error, lock]);
  return (
    <div className="kp-layer kp-layer-center" onClick={onCancel}>
      <div className="kp-dialog" role="alertdialog" aria-modal="true" aria-labelledby="kp-delete-title"
        aria-describedby="kp-delete-body" onClick={event => event.stopPropagation()}>
        <div className="kp-delete-scroll">
          <h2 id="kp-delete-title">刪除「{room.title}」的 K 紀錄？</h2>
          <div id="kp-delete-body">
            <p>{projectName && `專案「${projectName}」 · `}訊息紀錄 {messageCount} 則</p>
            {detail && <p>{detail}</p>}
            <p>會刪除 K 手機端存放的這個對話，包括訊息紀錄與未送出的草稿，刪除後無法復原。</p>
            <p>{PROVIDER_NAME[room.provider] ?? '原生核心'} 自己保存的對話紀錄，以及手機專案與專案檔案都會保留。</p>
          </div>
          {lock && <div ref={error ? null : issue} className="kp-notice kp-notice-warn" role="status">{lock}，現在不能刪除。</div>}
          {error && <div ref={issue} className="kp-notice kp-notice-error" role="alert">{error}</div>}
        </div>
        <div className="kp-row kp-confirm-actions">
          <button ref={cancel} type="button" className="kp-button" onClick={onCancel}>取消</button>
          {onRefresh ? (
            <button key="read" type="button" className="kp-button" onClick={onRefresh}>重新讀取</button>
          ) : (
            <button key="delete" type="button" className="kp-button kp-danger" disabled={!ready || Boolean(lock)} onClick={onConfirm}>確認刪除</button>
          )}
        </div>
      </div>
    </div>
  );
}

function RenameDialog({item = '對話', initial, error, onRefresh, onCancel, onSubmit}) {
  const [value, setValue] = useState(initial);
  const input = useRef(null);
  useEffect(() => input.current?.focus(), []);
  return (
    <div className="kp-layer kp-layer-center" onClick={onCancel}>
      <form className="kp-dialog" role="dialog" aria-modal="true" aria-label={`重新命名${item}`}
        onClick={event => event.stopPropagation()} onSubmit={event => {
          event.preventDefault();
          if (!onRefresh && value.trim()) onSubmit(value.trim());
        }}>
        <h2>重新命名{item}</h2>
        <input ref={input} aria-label={`${item}名稱`} value={value} maxLength={200} onChange={event => setValue(event.target.value)} />
        {error && <div className="kp-notice kp-notice-error" role="alert">
          {error}
          {onRefresh && <button type="button" className="kp-button" onClick={onRefresh}>重新讀取</button>}
        </div>}
        <div className="kp-row kp-end">
          <button type="button" className="kp-button" onClick={onCancel}>取消</button>
          <button type="submit" className="kp-button kp-primary" disabled={!!onRefresh || !value.trim()}>儲存</button>
        </div>
      </form>
    </div>
  );
}

createRoot(document.getElementById('root')).render(<App />);
