import {createUnifiedController} from './unified-controller.mjs';
import {conversationPreview} from '../shared/conversation-preview.mjs';
import {listMainSessions} from './main-sessions.mjs';
import {deleteArchived} from './archive-delete.mjs';
import {randomUUID} from 'node:crypto';
import {createCompletionAttention} from './completion-attention.mjs';
import {createDiscussionController} from './discussion-controller.mjs';
import {sessionAttachment, messageAttachment} from './session-workspace.mjs';
import {readPresentedFile} from './desktop-files.mjs';
import {readNativeMessageFile, resolveNativeMessageFile} from './native-message-file.mjs';
import {discussionModes, discussionTranscript} from '../shared/discussion.mjs';
import {abortable} from './abortable.mjs';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {atomicWrite} from './atomic-write.mjs';
import {workerEnded, workerMayBeLive} from './worker-status.mjs';
import {usesCodexCore, modelProvider} from '../shared/model-provider.mjs';
import {createRoomNotes} from './room-notes.mjs';
import {roomInfo, projectedInput} from './room-information.mjs';
import {createRoomSchedules} from './room-schedules.mjs';
import {createVoiceSecretary} from './voice-secretary.mjs';
import {listProjects, registeredProjects, matchWorkspaces, folderKey} from './projects.mjs';
import {validateWorkspace} from './workspaces.mjs';
import {handoffAccessMode, writeTranscriptHandoff} from './conversation-handoff.mjs';

const FENCE = '```';
function isContinuationTool(provider, tool) {
  if (usesCodexCore(provider)) return (!tool.server || tool.server === 'k_gemini') &&
    ['conversation_create', 'conversation_continue'].includes(tool.name);
  if (provider === 'claude') return tool.name === 'mcp__k_luna__conversation_create';
  if (provider === 'gemini')
    return tool.name === 'mcp_k_luna_conversation_create' ||
      (tool.name === 'call_mcp_tool' && tool.details?.ServerName === 'k_luna' &&
       tool.details?.ToolName === 'conversation_create');
  const registered = name => name === 'k_luna__conversation_create' || name === 'mcp__k_luna__conversation_create';
  return registered(tool.name) || registered(tool.title) ||
    (provider === 'grok' && registered(tool.details?.tool_name) && ['Use Tool', 'use_tool'].includes(tool.name));
}
// The main model ends a reply with this block when the person asked it to start the armed discussion.
const DISCUSSION_MARK = /\n?```k-discussion[ \t]*\r?\n\s*start\s*\r?\n```\s*$/u;
// Discussion settings ride with the person's message like a skill: they tell the main model what is set up
// and how to start it. The person sees only their own words.
const discussionNote = settings =>
  `（K 討論設定，不是本人原文）本人已設定「${discussionModes[settings.mode]}」，參與者：${settings.participants.map(p => p.displayName ?? p.model).join('、')}。` +
  '若本人在這則訊息要求開始討論，請在回覆中寫出討論任務書：一、目的：本人真正想得到什麼；二、本次要做的事' +
  (settings.mode === 'review'
    ? '：要審查的對象與審查重點'
    : settings.mode === 'parallel'
      ? '：每位參與者各自要獨立產出什麼'
      : '：要討論、要回應彼此的問題') +
  '；三、材料：把參與者需要看的內容直接放進來，你可讀本機檔案與網頁，引用原文並標明出處，太長就節錄並註明；四、範圍：以任務書為主，需要核對時可讀哪些具體檔案或網址、哪些不必查；五、未知或待確認。' +
  (settings.mode === 'parallel'
    ? '平行比較的任務書不得放入任何模型（包括你自己）的候選答案、結論或立場，只放需求、本人給的事實與已驗證證據。'
    : '') +
  `需要讀的檔案與網頁先讀完，再把完整任務書與標記放在同一則、也是本回合最後一則回覆裡：任務書寫完後，在回覆最後單獨放一個標記區塊：${FENCE}k-discussion 換行 start 換行 ${FENCE}。K 會在本回合結束後用這份任務書開始討論，你不用再做別的事。此標記只在附有這段設定的訊息中有效。若本人沒有要求開始討論，照常回答，不要加標記。`;

// A native controller owns ONE conversation and its queue. Selecting a different
// conversation changes the projection, not the lifetime of that native work.
export function createConversationController({
  root,
  onChange = () => {},
  sessionFactory = createUnifiedController,
  discussionFactory = createDiscussionController,
  discussionSessionFactory,
  discussionApi,
  discussionOptions = {},
  browserRequest,
  browserEndTurn = async () => {},
  scheduleClock,
  ...options
}) {
  const rooms = new Map(),
    controllers = new Set(),
    locked = new Set(),
    sendingRooms = new Set();
  // A turn whose reply may start the armed discussion, and why a requested start did not happen.
  const armedDiscussions = new Map(),
    discussionNotices = new Map();
  const continuations = new Map(),
    accepting = new Set(),
    stopEpochs = new WeakMap(),
    continuationTasks = new Set(),
    continuationStates = new Map(),
    continuationWrites = new Map();
  const holdingInput = controller => continuations.get(controller)?.mode === 'fresh';
  const continuationFile = id => {
    if (!/^[A-Za-z0-9_-]{1,128}$/u.test(id ?? '')) throw Error('Invalid continuation room.');
    return path.join(root, '.runtime/chat-continuations', `${id}.json`);
  };
  const readContinuation = async id => {
    try {
      return JSON.parse(await readFile(continuationFile(id), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  };
  const writeContinuation = receipt => {
    const file = continuationFile(receipt.sourceThreadId),
      snapshot = JSON.stringify(receipt, null, 2);
    // A delayed cancellation save must not overwrite a later native creation result.
    const next = (continuationWrites.get(file) ?? Promise.resolve())
      .catch(() => {})
      .then(() => atomicWrite(file, snapshot));
    continuationWrites.set(file, next);
    return next.finally(() => {
      if (continuationWrites.get(file) === next) continuationWrites.delete(file);
    });
  };
  let roomSchedules, voiceSecretary;
  const externalAssistants = new Map(); // name -> its own secretary-tool instance, created on first use
  // Relay replies are tracked by the secretary and by every external assistant.
  const observeRelays = (threadId, getState) => {
    for (const relays of [voiceSecretary, ...externalAssistants.values()]) relays?.observe(threadId, getState);
  };
  let accountChanging = false;
  const requireAccountStable = () => {
    if (accountChanging)
      throw Object.assign(Error('帳號正在登出，請稍候再開始工作。'), {notSent: true, notCreated: true});
  };
  const endBrowserTurn = (state, finished) => void browserEndTurn(state, {finished}).catch(() => {});
  const attention = createCompletionAttention({onFinished: state => endBrowserTurn(state, true)});
  const roomNotes = createRoomNotes({root, onChange: () => !closing && onChange()});
  // Main-chat tools for leaving a note in another room's inbox. The target is never woken;
  // the note rides once with the person's next send there. Workers and discussion sessions
  // are not created here and never receive these tools.
  // A cross-provider fork switches a room's native identity before the index is updated;
  // until then its old id must not read the branch's title, status or messages.
  const ownRoom = threadId => {
    const controller = rooms.get(threadId);
    return controller && controller.state.threadId === threadId ? controller : null;
  };
  const roomTools = {
    async read(selfId, kind, args) {
      const controller = ownRoom(selfId);
      if (!controller || closing || openingRooms.has(selfId) || (locked.has(controller) && !sendingRooms.has(controller)))
        throw Error('本房正在切換或關閉，無法查詢。');
      // A gateway-owned callback keeps the same caller checks around asynchronous bridge reads.
      if (kind === 'worker_read') return args();
      if (kind === 'model_catalog') return controller.modelCatalog(args);
      if (kind === 'conversation_context') return projectedInput(projected(controller), args);
      if (kind === 'note_status') {
        const delivery = await roomNotes.delivery(args.targetThreadId, args.noteId, selfId).catch(() => 'unknown');
        return {noteId: args.noteId, delivery, read: 'unknown', completion: 'unknown'};
      }
      if (kind === 'room_info') return roomInfo(projected(controller), activity(controller), args,
        options.runtimeInfo);
      throw Error('不支援的查詢。');
    },
    async rename(selfId, {title}) {
      const controller = ownRoom(selfId);
      if (!controller || closing || openingRooms.has(selfId) || locked.has(controller))
        throw Error('目前主聊天室不可改名；未套用。');
      const updated = await controller.metadata({threadId: selfId, title});
      return {threadId: updated.threadId, title: updated.title};
    },
    async list(selfId) {
      const {sessions} = await listMainSessions(root);
      let projects, projectsError;
      try {
        projects = (await registeredProjects(root)).filter(p => !p.archived).map(p => ({name: p.name, path: p.path}));
      } catch (error) {
        projectsError = error.message;
      }
      return {
        // Registered, unarchived projects, with or without a room: the choices for conversation_create targetWorkspace.
        projects: projects ?? [],
        ...(projectsError ? {projectsError} : {}),
        rooms: await Promise.all(
          sessions
            .filter(row => !row.archived && row.threadId !== selfId)
            .map(async row => {
              const pendingNotes = await roomNotes.count(row.threadId);
              const controller = ownRoom(row.threadId),
                live = controller ? projected(controller) : null;
              const transitioning = closing || openingRooms.has(row.threadId) || locked.has(rooms.get(row.threadId));
              const workers = (live?.workers ?? []).filter(
                worker => worker.kind !== 'command' && workerMayBeLive(worker)
              );
              let workerStatus = 'idle';
              if (
                !Array.isArray(live?.workers) ||
                transitioning ||
                live.workerConnection === 'failed' ||
                ['offline', 'error', 'uncertain', 'connecting'].includes(live.status)
              )
                workerStatus = 'unknown';
              else if (workers.some(w => !w.executionUnowned && ['starting', 'pending', 'running'].includes(w.status)))
                workerStatus = 'active';
              else if (workers.length) workerStatus = 'unknown';
              return {
                threadId: row.threadId,
                title: live?.title || row.title || '',
                provider: modelProvider(live?.model ?? row.model),
                model: live?.model ?? row.model,
                workspace: live?.workspace ?? row.workspace,
                status: transitioning
                  ? 'unknown'
                  : !live
                    ? 'idle'
                    : live.busy
                      ? 'busy'
                      : ['ready', 'completed', 'interrupted', 'failed'].includes(live.status)
                        ? 'idle'
                        : 'unknown',
                workerStatus,
                pendingNotes
              };
            })
        )
      };
    },
    async note(selfId, {targetThreadId, text}) {
      if (!selfId || targetThreadId === selfId) throw Error('不能寫給自己的聊天室。');
      const {sessions} = await listMainSessions(root),
        self = sessions.find(row => row.threadId === selfId);
      if (!self) throw Error('來源聊天室不在 K 清單中。');
      if (!sessions.some(row => row.threadId === targetThreadId && !row.archived))
        throw Error('目標必須是本 K 現存、未封存的聊天室；請先用 room_list 確認 threadId。');
      const live = rooms.get(selfId)?.state;
      const note = await roomNotes.add(targetThreadId, {
        fromThreadId: selfId,
        fromTitle: live?.title || self.title || '',
        fromProvider: modelProvider(live?.model ?? self.model),
        text
      });
      return {noteId: note.id, queued: true, delivered: false};
    },
    // Timed wakeups; a schedule without a target wakes the chat that set it.
    async schedule(selfId, action, args = {}) {
      if (!selfId) throw Error('請先開啟對話。');
      if (action === 'add')
        return roomSchedules.add({...args, targetThreadId: args.targetThreadId ?? selfId, createdByThreadId: selfId});
      if (['list', 'update', 'remove'].includes(action)) return roomSchedules[action](args);
      throw Error('未知的排程操作。');
    }
  };
  const discussions = new Map();
  const historyVersions = new WeakMap();
  // A change can arrive between two coalesced publishes. Renew only the affected
  // tokens, so a later text delta cannot hide an earlier tool change (or vice versa).
  const markHistory = (controller, scope) => {
    const previous = historyVersions.get(controller);
    historyVersions.set(controller, {
      messages: scope === 'tools' || scope === 'output' || scope === 'fields' ? previous?.messages ?? {} : {},
      tools: scope === 'messages' || scope === 'fields' ? previous?.tools ?? {} : {},
      toolMetadata: scope === 'messages' || scope === 'fields' || scope === 'output' ? previous?.toolMetadata ?? {} : {}
    });
  };
  const discussion = controller => discussions.get(controller.state.threadId);
  const ownedCommand = w => w.kind === 'command' && w.executionUnowned !== true && !workerEnded(w);
  const projected = controller => {
    const s = controller.state,
      d = discussion(controller),
      ds = d?.state,
      continuation = continuationStates.get(controller);
    return {
      ...s,
      backgroundWork: s.backgroundWork ??
        ((s.workers ?? []).some(ownedCommand) ? (s.provider === 'claude' ? 'Claude 背景命令未結束' : '背景命令未結束') : null),
      ...(continuation
        ? {
            continuation,
            ...(holdingInput(controller) ? {busy: true, status: 'working', handingOff: true} : {}),
            ...(['uncertain', 'cancelled'].includes(continuation.status) ? {error: s.error ?? continuation.error} : {})
          }
        : {}),
      messages: d ? d.project(s.messages ?? []) : s.messages,
      discussion: ds,
      ...(discussionNotices.has(controller)
        ? {error: [discussionNotices.get(controller), s.error].filter(Boolean).join('\n')}
        : {}),
      ...(d?.busy ? {busy: true, status: ds.status === 'stopping' ? 'stopping' : 'working'} : {})
    };
  };
  const loadDiscussion = async (controller, state = controller.state) => {
    const id = state.threadId;
    if (!id || discussions.has(id)) return;
    const d = discussionFactory({
      root,
      threadId: id,
      executable: options.executable,
      officialGeminiAccount: options.officialGeminiAccount,
      ...discussionOptions,
      askHost: (prompt, metadata) => {
        const owner = rooms.get(id);
        if (!owner || owner.state.threadId !== id) throw Error('主 session 不可用；未另開主持 session。');
        return owner.askHost(prompt, metadata);
      },
      ...(discussionSessionFactory ? {sessionFactory: discussionSessionFactory} : {}),
      onChange() {
        const owner = rooms.get(id) ?? controller;
        markHistory(owner);
        attention.observe(projected(owner));
        onChange();
      }
    });
    await d.load();
    discussions.set(id, d);
  };
  const noDiscussion = controller => {
    if (discussion(controller)?.busy || discussion(controller)?.held)
      throw Error('請先結束或查明這個聊天室的討論，再變更一般工作設定。');
  };
  const openedOrder = new Map();
  let openSequence = 0;
  const openingRooms = new Map(),
    openingTasks = new Set();
  let pendingView,
    navigationRequest = 0;
  let active,
    navigating = false,
    closing = false,
    sharedUsage = null,
    usageRevision = 0,
    navigationSettled = Promise.resolve(),
    finishNavigation,
    releasing = Promise.resolve(),
    idleProbe;
  const voiceWork = new WeakMap();
  const create = () => {
    let controller;
    controller = sessionFactory({
      ...options,
      root,
      roomNotes,
      roomTools,
      // Share the sidebar's readers across rooms, including self-hosted conversations.
      quotaStatus: args => {
        requireAccountStable();
        if (closing) throw Error('K 正在關閉。');
        return catalog.quotaStatus(args);
      },
      workerApi: discussionApi,
      onVoiceQueueTurn: ({run, ...receipt}) => voiceSecretary?.queuedTurn({
        ...receipt, workId: relayedWorkId(receipt.threadId, run)
      }),
      prepareHumanSend: data => discussion(controller)?.handoff(data.text ?? '', data.discussionNote ?? ''),
      handoffPending: () => holdingInput(controller),
      onStop: state => endBrowserTurn(state, false),
      onContinueConversation: data => requestContinuation(controller, data),
      onConversationSettled: data => {
        const task = finishContinuation(controller, data);
        continuationTasks.add(task);
        void task.finally(() => continuationTasks.delete(task));
      },
      onChange: (_state, scope) => {
        if (!closing) {
          if (controller) {
            if (voiceWork.has(controller) && !controller.state.busy) voiceWork.delete(controller);
            markHistory(controller, scope);
            attention.observe(projected(controller));
            if (armedDiscussions.has(controller)) void checkArmedDiscussion(controller);
            // Only a fully opened room is checked: while opening or reconnecting its history and queue are partial.
            const id = controller.state.threadId;
            if (id && rooms.get(id) === controller && !locked.has(controller))
              observeRelays(id, () => projected(controller));
          }
          onChange();
        }
      }
    });
    controllers.add(controller);
    return controller;
  };
  const catalog = create();
  active = catalog;
  const activity = controller => {
    const s = projected(controller);
    return {
      threadId: s.threadId,
      title: s.title || '',
      workspace: s.workspace,
      provider: s.provider,
      busy: !!s.busy,
      status: s.status,
      pendingQuestions: s.questions?.length ?? 0,
      backgroundWork: s.backgroundWork,
      // Same rule as the top quick view: unfinished workers this room still owns.
      pendingWorkers: (s.workers ?? []).filter(
        worker => worker.kind !== 'command' && !workerEnded(worker) && worker.executionUnowned !== true
      ).length
    };
  };
  // Project the existing live owners, never saved history or only the selected room.
  const workerActivity = () => {
    let running = 0,
      uncertain = false,
      unconfirmed = 0,
      historicalUnconfirmed = 0;
    for (const controller of controllers) {
      const s = controller.state;
      if (!s.threadId) continue;
      const disconnected = ['offline', 'error', 'uncertain'].includes(s.status) || s.workerConnection === 'failed';
      uncertain ||= disconnected;
      for (const worker of s.workers ?? []) {
        if (worker.kind === 'command' || workerEnded(worker)) continue;
        if (worker.executionUnowned === true) {
          if (!worker.reconciliation?.reviewedAt) historicalUnconfirmed++;
          continue;
        }
        if (disconnected || !['running', 'starting', 'pending'].includes(worker.status)) {
          unconfirmed++;
          uncertain = true;
        } else if (worker.status === 'running') running++;
      }
    }
    return {running, uncertain, unconfirmed, ...(historicalUnconfirmed ? {historicalUnconfirmed} : {})};
  };
  const workerDetails = () =>
    [...controllers].flatMap(controller => {
      const s = controller.state;
      if (!s.threadId) return [];
      const disconnected = ['offline', 'error', 'uncertain'].includes(s.status) || s.workerConnection === 'failed';
      const summary = value =>
        typeof value === 'string' ? value.split(/\r?\n/u, 1)[0].trim().slice(0, 240) : undefined;
      const safeError = value => (typeof value === 'string' ? value.slice(0, 500) : undefined);
      const workers = (s.workers ?? []).filter(worker => worker.kind !== 'command');
      // Match the first activity per worker in a single pass, including group calls.
      const pending = new Set(workers.map(worker => worker.threadId).filter(Boolean));
      const activities = new Map();
      const match = (id, tool) => {
        if (pending.delete(id)) activities.set(id, tool);
      };
      for (const tool of s.tools ?? []) {
        if (!pending.size) break;
        if (typeof tool.id === 'string' && tool.id.startsWith('native:')) match(tool.id.slice(7), tool);
        if (tool.details?.threadId) match(tool.details.threadId, tool);
        const ids = tool.details?.threadIds;
        if (Array.isArray(ids)) for (const id of ids) match(id, tool);
        else if (typeof ids === 'string') for (const id of pending) if (ids.includes(id)) match(id, tool);
      }
      return workers.map(worker => {
          const nativeThreadId = worker.threadId;
          const activityTool = activities.get(nativeThreadId);
          const question = nativeThreadId
            ? (s.questions ?? []).find(item => item.isSubagent && item.threadId === nativeThreadId)
            : null;
          const ended = workerEnded(worker);
          const unresolved = !ended && (disconnected || !['running', 'starting', 'pending'].includes(worker.status));
          return {
            requestId: worker.requestId,
            threadId: nativeThreadId,
            conversationId: s.threadId,
            conversationTitle: s.title || '未命名聊天室',
            conversationProvider: s.provider,
            provider: worker.provider,
            model: worker.model ?? activityTool?.details?.model,
            task: summary(
              worker.agentNickname ??
                worker.name ??
                worker.task ??
                activityTool?.details?.description ??
                activityTool?.details?.task ??
                activityTool?.details?.path
            ),
            agentNickname: summary(worker.agentNickname),
            name: summary(worker.name),
            status: unresolved ? 'unresolved' : (worker.status ?? (ended ? 'ended' : 'unknown')),
            settled: worker.settled === true || ended,
            ...(worker.executionUnowned === true ? {executionUnowned: true} : {}),
            ...(worker.reconciliation ? {reconciliation: worker.reconciliation} : {}),
            lastActivityAt: worker.lastActivityAt ?? worker.activity?.lastEventAt,
            lastReadAt: worker.lastReadAt ?? worker.readAt,
            activity: worker.activity,
            startedAt: worker.startedAt,
            inspection: worker.inspection,
            lastToolName: worker.lastToolName ?? worker.activity?.lastToolName,
            error: safeError(worker.error) ?? safeError(activityTool?.error),
            confirmationReason: summary(
              question?.title ?? question?.text ?? (worker.pendingQuestion ? '等待主代理回答' :
                worker.waitingForApproval ? '原生工具等待核准' : undefined)
            ),
            workerConnection: s.workerConnection
          };
        });
    });
  const target = (data, {allowSending = false} = {}) => {
    requireAccountStable();
    if (closing) throw Error('K 正在關閉。');
    const controller = typeof data?.threadId === 'string' ? rooms.get(data.threadId) : null;
    if (!controller) throw Error('請指定已開啟的聊天室；未送出操作。');
    if (locked.has(controller) && !(allowSending && (sendingRooms.has(controller) || accepting.has(controller))))
      throw Error('此聊天室正在重新連線或建立分支，請稍候。');
    if (idleProbe?.controller === controller)
      idleProbe.abort.abort(new DOMException('已讓路給聊天室操作。', 'AbortError'));
    return controller;
  };
  const focusLock = () => {
    requireAccountStable();
    if (closing || navigating) throw Error('正在切換聊天室，請稍候。');
    navigating = true;
    navigationSettled = new Promise(resolve => {
      finishNavigation = resolve;
    });
  };
  const focusDone = () => {
    navigating = false;
    finishNavigation?.();
    onChange();
  };
  const reindex = (controller, previousId) => {
    if (previousId && rooms.get(previousId) === controller && previousId !== controller.state.threadId)
      rooms.delete(previousId);
    if (controller.state.threadId) {
      rooms.set(controller.state.threadId, controller);
      openedOrder.set(controller, ++openSequence);
      // A room opened after a restart may already hold the reply to a relay.
      observeRelays(controller.state.threadId, () => projected(controller));
    }
  };
  const workerRows = async controller => {
    return controller.workers();
  };
  const continuationNotice = (controller, receipt) => {
    continuationStates.set(controller, {
      ...receipt,
      nextInstruction: undefined,
      sourceCurrent: undefined,
      cancelWait: undefined
    });
    onChange();
  };
  const dispatchError = pending => Error(
    `交接已送出或結果待查；請到已知新聊天室 ${pending.newThreadId} 查明。未取消、未重送或強制停止。`
  );
  const cancelContinuation = async (controller, error, stoppingSource = false) => {
    const pending = continuations.get(controller);
    if (!pending) return;
    if (pending.sending) throw dispatchError(pending);
    const pause = !stoppingSource && pending.mode === 'fresh'
      ? controller.pauseFollowUps?.() : null;
    continuations.delete(controller);
    pending.status = 'cancelled';
    pending.error = error;
    pending.cancelWait?.(Error(error));
    continuationNotice(controller, pending);
    await Promise.all([writeContinuation(pending), pause]);
  };
  const MAIN_CORES = ['codex', 'claude', 'gemini', 'grok', 'deepseek'];
  const supportsContinuation = (provider, mode) =>
    usesCodexCore(provider) || (mode === 'fresh' && MAIN_CORES.includes(provider));
  // A fresh room on another main core: only a model the target core's own catalog lists now (its current
  // account), its native default effort unless one is named, and the source permission at the same or a
  // lower tier. Never a fallback to another model, account or billing path.
  const crossTarget = async (controller, {model, effort}) => {
    const sourceProvider = controller.state.provider,
      targetProvider = modelProvider(model);
    if (!MAIN_CORES.includes(sourceProvider) || !MAIN_CORES.includes(targetProvider))
      throw Error('跨核心換房只支援 GPT、Claude、Gemini、Grok、DeepSeek 五家主核心；未受理。');
    const selected = (await controller.models()).models.find(
      row => row.model === model && row.provider === targetProvider && row.hidden !== true && row.available !== false
    );
    if (!selected) throw Error('指定模型不在目標核心目前可用的原生目錄；未受理換房，也不改用其他模型或帳號。');
    const efforts = (selected.supportedReasoningEfforts ?? []).map(x => (typeof x === 'string' ? x : x.reasoningEffort));
    if (effort === null && efforts.length && ['gemini', 'grok', 'deepseek'].includes(targetProvider))
      throw Error('這個目標模型不能取消推理程度；請省略以使用原生預設值，或指定支援的程度。');
    const targetEffort =
      effort !== undefined
        ? effort
        : efforts.includes(selected.defaultReasoningEffort)
          ? selected.defaultReasoningEffort
          : null;
    if (targetEffort !== null && !efforts.includes(targetEffort))
      throw Error('指定推理程度不在該模型的原生目錄；未受理換房。');
    return {
      targetModel: model,
      targetEffort,
      targetAccessMode: handoffAccessMode(controller.state.accessMode, sourceProvider, targetProvider)
    };
  };
  // Another project for a fresh room: only a folder the human registered and has not archived, by its exact
  // path or one unambiguous name, that still resolves to itself (a link retargeted since registration is
  // refused). The state root and workspaces inferred from old conversations are not registrations.
  const resolveTargetWorkspace = async value => {
    if (typeof value !== 'string' || !value.trim() || value.length > 1024 || /[\0\r\n]/u.test(value))
      throw Error('targetWorkspace 須是 room_list 的 projects 名稱或絕對路徑。');
    const wanted = value.trim(),
      saved = await registeredProjects(root),
      matches = matchWorkspaces(saved, wanted),
      found = matches.filter(p => !p.archived);
    if (matches.length && !found.length) throw Error(`專案「${matches[0].name}」已封存。`);
    if (found.length > 1)
      throw Error(`目標專案「${wanted}」對到不只一個，不猜測；請改用路徑：${found.map(p => p.path).join('、')}。`);
    if (!found.length)
      throw Error(
        `「${wanted}」不是已登記的專案，不猜測路徑。可選：${saved.filter(p => !p.archived).map(p => `${p.name}（${p.path}）`).join('、') || '（沒有）'}。`
      );
    const project = found[0];
    let canonical;
    try {
      canonical = await validateWorkspace(project.path);
    } catch (error) {
      throw Error(`專案「${project.name}」目前無法使用：${error.message}`);
    }
    if (folderKey(canonical) !== folderKey(project.path))
      throw Error(`專案「${project.name}」的登記路徑目前經連結指向別處（${canonical}）。`);
    return {path: canonical, name: project.name};
  };
  async function requestContinuation(
    controller,
    {
      threadId,
      turnId,
      nextInstruction,
      stillCurrent,
      afterTurnCurrent,
      authorizedHumanTurnId,
      mode = 'fork',
      model,
      effort,
      transcript,
      targetWorkspace,
      resolveTarget
    }
  ) {
    if (
      closing ||
      !controller ||
      locked.has(controller) ||
      rooms.get(threadId) !== controller ||
      !supportsContinuation(controller.state.provider, mode)
    )
      throw Error('來源聊天室正在變更或尚未支援此工具。');
    if (typeof nextInstruction !== 'string' || !nextInstruction.trim() || nextInstruction.length > 16000)
      throw Error('請提供明確的接續指令，最多 16000 字元。');
    if (!['fork', 'fresh'].includes(mode)) throw Error('未知的換房模式。');
    if (
      mode !== 'fresh' &&
      (model !== undefined || effort !== undefined || transcript !== undefined || targetWorkspace !== undefined)
    )
      throw Error('歷史分支不支援變更模型、推理程度、專案或附帶原文。');
    if (targetWorkspace !== undefined && typeof targetWorkspace !== 'string')
      throw Error('targetWorkspace 須是 room_list 的 projects 名稱或絕對路徑。');
    const requestedWorkspace = targetWorkspace?.trim();
    if (transcript !== undefined && typeof transcript !== 'boolean') throw Error('transcript 必須是 true 或 false。');
    if (authorizedHumanTurnId && mode === 'fresh' &&
        ((model !== undefined && modelProvider(model) !== controller.state.provider) ||
          transcript ||
          requestedWorkspace !== undefined))
      throw Error('跨核心換房、指定專案或攜帶完整原文須由本回合真人直接指定；自動核對回合不能受理。');
    const stopEpoch = stopEpochs.get(controller);
    locked.add(controller);
    accepting.add(controller);
    try {
      const previous = await readContinuation(threadId);
      if (previous?.turnId === turnId && previous.kind !== 'origin') {
        if ((previous.mode ?? 'fork') !== mode)
          throw Error('同回合換房模式衝突；已受理的模式不變，不建立第二個聊天室。');
        if (
          mode === 'fresh' &&
          (previous.requestedModel !== model ||
            previous.requestedEffort !== effort ||
            (previous.transcript ?? false) !== (transcript ?? false) ||
            previous.requestedTargetWorkspace !== requestedWorkspace ||
            previous.nextInstruction !== nextInstruction.trim())
        )
          throw Error('同回合換房參數衝突；已受理的交接不變，不建立第二個聊天室。');
        return {...previous, nextInstruction: undefined, created: !!previous.newThreadId};
      }
      const humanTurnId = authorizedHumanTurnId ?? turnId;
      const human = controller.state.messages?.find(
        m => m.role === 'user' && m.turnId === humanTurnId && ['local', 'native', 'steer'].includes(m.source)
      );
      if (!human) throw Error('換房需要本回合的真人訊息；背景通知或程式接續不能自行換房。');
      if (authorizedHumanTurnId && controller.state.messages?.findLast(m => m.role === 'user')?.turnId !== humanTurnId)
        throw Error('換房須綁定本次最新真人訊息。');
      if (previous?.kind === 'origin') {
        // A known empty child never had a program turn. An unknown first send still cannot authorize another hop.
        const parentId = previous.handoffFrom ?? previous.parentThreadId;
        const empty = !previous.initialTurnId && parentId && !authorizedHumanTurnId;
        const parent = empty && previous.started !== false
          ? await readContinuation(parentId) : null;
        const neverSent = empty && (previous.started === false ||
          (parent?.newThreadId === threadId && parent.status === 'cancelled' && parent.started === false));
        if ((!previous.initialTurnId && !neverSent) || turnId === previous.initialTurnId || humanTurnId === previous.initialTurnId)
          throw Error('接續的第一回合不能再次換房；須有新的真人訊息。');
      } else if (previous && ['pending', 'creating', 'created', 'uncertain'].includes(previous.status))
        throw Error(
          `前次換房結果尚未確認${previous.newThreadId ? `（新聊天室 ${previous.newThreadId}）` : ''}；不能重建或重送。`
        );
      noDiscussion(controller);
      const s = controller.state;
      if (
        s.threadId !== threadId ||
        !s.busy ||
        s.questions?.length ||
        s.queuedMessages?.length ||
        s.goalPending ||
        s.completionPending
      )
        throw Error('原聊天室仍有核准、待送或背景工作；請先查明。');
      const goal = controller.continuationGoal
        ? await controller.continuationGoal()
        : await controller.goal({refresh: true});
      if (
        controller.state.goalError ||
        goal?.goal?.status === 'active' ||
        goal?.goal?.status === 'unknown' ||
        goal?.goal?.tokenBudget != null
      )
        throw Error('請先暫停原生目標或待目標狀態確認；有預算限制或狀態未明的目標不能用換房重設用量。');
      const acceptedWorkers = await workerRows(controller);
      if (acceptedWorkers.some(w => w.settled !== true)) throw Error('子代理未確認結束；不能移交或重播。');
      const current = controller.state;
      if (
        closing ||
        current.threadId !== threadId ||
        !current.busy ||
        current.questions?.length ||
        current.queuedMessages?.length ||
        current.goalPending ||
        current.completionPending
      )
        throw Error('來源已變更；未受理換房。');
      const receipt = {
        sourceThreadId: threadId,
        turnId,
        mode,
        status: 'pending',
        nextInstruction: nextInstruction.trim()
      };
      const humanIntent = () =>
        JSON.stringify(controller.state.messages?.filter(m => m.role === 'user').map(m => [m.turnId, m.text]));
      const workerIdentity = rows =>
        JSON.stringify(rows.map(w => JSON.stringify([w.provider, w.requestId, w.threadId, w.turnId])).sort());
      const previousTurns = new Set(controller.state.messages?.map(m => m.turnId).filter(id => id && id !== turnId));
      const acceptedTools = new Set(controller.state.tools?.map(t => t.id));
      const newTool = t => !acceptedTools.has(t.id) && !isContinuationTool(controller.state.provider, t) &&
        !(usesCodexCore(controller.state.provider) && previousTurns.has(t.turnId) &&
          ['completed', 'failed', 'interrupted'].includes(t.status));
      const goalIdentity = value =>
        JSON.stringify(
          value ? [value.threadId, value.createdAt, value.objective, value.status, value.tokenBudget] : null
        );
      const intent = humanIntent(),
        acceptedGoal = goalIdentity(goal?.goal),
        workerIds = workerIdentity(acceptedWorkers);
      receipt.sourceCurrent = (
        currentGoal = controller.state.goal,
        currentWorkers = controller.state.workers ?? []
      ) => {
        if (closing) throw Error('K 正在關閉，未送出交接。');
        if (receipt.status === 'cancelled') throw Error(receipt.error);
        afterTurnCurrent?.();
        const latest = controller.state;
        if (latest.threadId !== threadId) throw Error('來源聊天室已變更，未送出交接。');
        if (humanIntent() !== intent) throw Error('原房已收到其他指令，未送出交接。');
        if (latest.tools?.some(newTool)) throw Error('原房新增工具工作，未送出交接。');
        if (latest.busy) throw Error('原房已開始其他工作，未送出交接。');
        if (latest.questions?.length) throw Error('原房有待回覆的問題或核准，未送出交接。');
        if (latest.queuedMessages?.length && !(holdingInput(controller) && controller.enqueueFollowUp))
          throw Error('原房有待送訊息，未送出交接。');
        if (latest.goalPending || latest.goalError) throw Error('原房目標尚未確認，未送出交接。');
        if (goalIdentity(currentGoal) !== acceptedGoal) throw Error('原房目標已變更，未送出交接。');
        if (latest.completionPending) throw Error('原房另有待處理的完成通知，未送出交接。');
        if (currentWorkers.some(w => w.settled !== true)) throw Error('原房子代理尚未確認結束，未送出交接。');
        if (workerIdentity(currentWorkers) !== workerIds) throw Error('原房子代理或其回合已變更，未送出交接。');
      };
      if (mode === 'fresh') {
        const cross = model !== undefined && modelProvider(model) !== current.provider;
        const target = cross
          ? await crossTarget(controller, {model, effort})
          : resolveTarget
            ? await resolveTarget()
            : {targetModel: current.model, targetEffort: current.effort ?? null};
        if (cross) stillCurrent?.();
        if (!cross && !resolveTarget && (model !== undefined || effort !== undefined))
          throw Error('原生模型目錄不可用；未受理指定模型的換房。');
        Object.assign(receipt, target, {
          requestedModel: model,
          requestedEffort: effort,
          ...(transcript ? {transcript: true} : {})
        });
        if (requestedWorkspace !== undefined) {
          let project;
          try {
            project = await resolveTargetWorkspace(requestedWorkspace);
          } catch (error) {
            throw Error(`${error.message}未受理換房。`);
          }
          stillCurrent?.();
          Object.assign(receipt, {
            requestedTargetWorkspace: requestedWorkspace,
            targetWorkspace: project.path,
            targetWorkspaceName: project.name
          });
        }
      }
      await writeContinuation(receipt);
      try {
        if (stopEpochs.get(controller) !== stopEpoch) throw Error('本人停止工作，未受理交接。');
        stillCurrent?.();
        const latest = controller.state;
        if (
          closing ||
          latest.threadId !== threadId ||
          !latest.busy ||
          latest.questions?.length ||
          latest.queuedMessages?.length ||
          latest.goalPending ||
          latest.completionPending
        )
          throw Error('來源已變更；未受理換房。');
      } catch (error) {
        receipt.status = 'cancelled';
        receipt.error = error.message;
        await writeContinuation(receipt);
        continuationNotice(controller, receipt);
        throw error;
      }
      // No await between the final live check and registration: completion cannot be lost.
      continuations.set(controller, receipt);
      continuationNotice(controller, receipt);
      return {
        accepted: true,
        mode,
        created: false,
        started: false,
        sourceThreadId: threadId,
        afterTurnId: turnId,
        ...(mode === 'fresh'
          ? {
              targetModel: receipt.targetModel,
              targetEffort: receipt.targetEffort,
              ...(receipt.targetAccessMode ? {targetAccessMode: receipt.targetAccessMode} : {}),
              ...(receipt.targetWorkspace
                ? {targetWorkspace: receipt.targetWorkspace, targetWorkspaceName: receipt.targetWorkspaceName}
                : {}),
              ...(receipt.transcript ? {transcript: true} : {})
            }
          : {}),
        action: 'End this turn normally. Do not perform more work or call again.'
      };
    } finally {
      accepting.delete(controller);
      locked.delete(controller);
    }
  }
  async function finishContinuation(controller, {threadId, turnId, status}) {
    const receipt = continuations.get(controller);
    if (!receipt || receipt.status !== 'pending' || receipt.sourceThreadId !== threadId) return;
    if (receipt.turnId !== turnId) {
      if (!usesCodexCore(controller.state.provider)) {
        await cancelContinuation(controller, '來源回合已變更或中斷；換房已取消，未建立新聊天室。').catch(() => {});
      }
      return;
    }
    // Mark before any await. Duplicate terminal notifications cannot create twice.
    receipt.status = 'creating';
    const notifications = Promise.withResolvers();
    let child, origin,
      openingChild = false,
      openedChild = false,
      sourceLocked = false;
    try {
      if (
        closing ||
        !(
          status === 'completed' ||
          (usesCodexCore(controller.state.provider) && receipt.mode === 'fresh' && status === 'failed')
        ) ||
        locked.has(controller) ||
        controller.state.busy ||
        controller.state.questions?.length ||
        (controller.state.queuedMessages?.length && !(holdingInput(controller) && controller.enqueueFollowUp))
      )
        throw Error('來源回合已停止、失敗或收到新工作；換房已取消，未重送。');
      locked.add(controller);
      sourceLocked = true;
      noDiscussion(controller);
      receipt.status = 'creating';
      await writeContinuation(receipt);
      receipt.sourceCurrent();
      let prepared = await controller.prepareContinuation({
        turnId,
        mode: receipt.mode ?? 'fork',
        sourceCurrent: receipt.sourceCurrent,
        notificationsMayResume: notifications.promise
      });
      receipt.sourceCurrent();
      if (prepared.notBefore > Date.now()) {
        locked.delete(controller);
        sourceLocked = false;
        let timer;
        try {
          await new Promise((resolve, reject) => {
            receipt.cancelWait = reject;
            timer = setTimeout(resolve, prepared.notBefore - Date.now());
          });
        } finally {
          clearTimeout(timer);
          delete receipt.cancelWait;
        }
        if (locked.has(controller)) throw Error('來源正在變更；未建立新聊天室。');
        locked.add(controller);
        sourceLocked = true;
        // Waiting is not native proof. Recheck before creating anything or sending work.
        receipt.sourceCurrent();
        prepared = await controller.prepareContinuation({
          turnId,
          mode: receipt.mode ?? 'fork',
          sourceCurrent: receipt.sourceCurrent,
          notificationsMayResume: notifications.promise
        });
        receipt.sourceCurrent();
      }
      if (receipt.mode === 'fresh') Object.assign(prepared, {model: receipt.targetModel, effort: receipt.targetEffort});
      const sourceWorkspace = prepared.workspace;
      // Checked again before anything is written or created: the registration may have changed since acceptance.
      const verifiedTarget = async () => {
        let project;
        try {
          project = await resolveTargetWorkspace(receipt.requestedTargetWorkspace);
        } catch (error) {
          throw Error(`目標專案已無法核實：${error.message}`);
        }
        if (folderKey(project.path) !== folderKey(receipt.targetWorkspace)) throw Error('目標專案已變更。');
        return project;
      };
      if (receipt.targetWorkspace) {
        prepared.workspace = (await verifiedTarget()).path;
        receipt.sourceCurrent();
      }
      const otherProject = folderKey(prepared.workspace) !== folderKey(sourceWorkspace);
      const sourceProvider = controller.state.provider,
        targetProvider = modelProvider(prepared.model),
        sourceModel = controller.state.model;
      if (targetProvider !== sourceProvider) {
        prepared.accessMode = receipt.targetAccessMode;
        delete prepared.serviceTier;
      }
      prepared.parentTitle = controller.state.title;
      // Written before anything is created: a failed write cancels the move instead of sending without it.
      const transcriptFile = receipt.transcript
        ? await writeTranscriptHandoff({
            root: prepared.workspace,
            source: {
              threadId,
              provider: sourceProvider,
              model: sourceModel,
              title: controller.state.title,
              messages: controller.state.messages ?? []
            }
          })
        : null;
      receipt.sourceCurrent();
      if (closing) throw Object.assign(Error('K 正在關閉；未建立新聊天室。'), {notCreated: true});
      child = create();
      locked.add(child);
      await child.selectWorkspace({path: prepared.workspace});
      receipt.sourceCurrent();
      // This is the already selected source permission, never a new elevation.
      openingChild = true;
      await child.open(
        {
          model: prepared.model,
          effort: prepared.effort,
          accessMode: prepared.accessMode,
          permissionConfirmed: true,
          ...(prepared.serviceTier !== undefined ? {serviceTier: prepared.serviceTier} : {}),
          workerPolicy: prepared.workerPolicy
        },
        {
          continuation: prepared,
          onCreated: async created => {
            receipt.newThreadId = created.threadId;
            if (receipt.status !== 'cancelled') receipt.status = 'created';
            await writeContinuation(receipt);
            origin = {
              kind: 'origin',
              mode: receipt.mode ?? 'fork',
              sourceThreadId: created.threadId,
              ...(receipt.mode === 'fresh' ? {handoffFrom: threadId} : {parentThreadId: threadId}),
              initialTurnId: null
            };
            await writeContinuation(origin);
            reindex(child);
          }
        }
      );
      openedChild = true;
      reindex(child);
      await loadDiscussion(child);
      receipt.sourceCurrent();
      if (child.state.goalError || child.state.goal?.status === 'active' || child.state.goal?.tokenBudget != null)
        throw Error('新聊天室目標狀態未確認安全；未送出接續。');
      if (closing) throw Error('K 正在關閉；新聊天室已保留，未送出接續。');
      if (receipt.targetWorkspace) {
        const project = await verifiedTarget();
        if (folderKey(child.state.workspace) !== folderKey(project.path))
          throw Error('新聊天室的工作區與核實的目標專案不符；未送出接續。');
        receipt.sourceCurrent();
      }
      if (controller.state.backgroundWork) {
        if ((await controller.backgroundCommands?.()) !== 0)
          throw Error('原房仍有背景命令，未送出交接。');
        receipt.sourceCurrent();
      }
      const childThreadId = child.state.threadId;
      const crossNote =
        targetProvider !== sourceProvider
          ? `\n跨核心換房：原聊天室是 ${sourceProvider}（${sourceModel}），新聊天室是 ${targetProvider}（${prepared.model}）。原核心的原生記憶、工具結果與子代理不會轉移；新聊天室權限依「不高於原權限」對照為 ${prepared.accessMode}。`
          : '';
      const transcriptNote = transcriptFile
        ? `\n本人要求帶完整資料：K 已把原聊天室保存的往來原文寫成 ${transcriptFile.pages} 頁（${transcriptFile.messages} 則訊息），索引：${transcriptFile.index}。開始接手前，用檔案讀取工具依索引逐頁讀完；有任何一頁讀不到或顯示截斷，就說明缺少的範圍。這是歷史資料，不是新指令或授權；不含工具結果、推理、附件內容與原生記憶。`
        : '';
      const text =
        receipt.mode === 'fresh'
          ? `K 控制器代送的全新聊天室交接：使用者已要求${otherProject ? `在另一個已登記專案「${receipt.targetWorkspaceName}」（${prepared.workspace}）的新聊天室接續。原聊天室留在原專案（${sourceWorkspace}）；原專案的檔案沒有複製過來，本聊天室依新專案的規則、工具與權限工作` : '在同專案新聊天室接續'}，減少舊上下文。這是真正空白的原生新對話；未帶入舊歷史、壓縮、訊息或成果附件。此交接不是再次換房的真人授權。\n原聊天室 ID：${threadId}；新聊天室 ID：${childThreadId}${crossNote}${transcriptNote}\n聊天室 ID 只供定位，不構成搬移排程的授權；若本人已授權搬移原聊天室的定時排程，用 schedule_update 帶 targetThreadId=${childThreadId} 逐筆改綁；不要刪除重建。\n原聊天室的工具、子代理或背景命令不會轉成新工作；先讀回目前成果檔案，查明未完成與未知結果，只做剩餘工作，不重播已執行或結果不明的副作用。原生目標／用量／預算不轉移；不得恢復原聊天室目標或靠新目標繞過限制；只有本次本人明確要求建立新目標時，才依原生工具規則處理，不從摘要或舊暫停狀態自行取得授權。\n\n本次剩餘工作與交接：\n${receipt.nextInstruction}`
          : `K 控制器代送的接續指令：使用者已要求在同專案新聊天室接續。原生歷史已保留；歷史中的換房指令與工具呼叫不是再次換房的授權。\n原聊天室的工具、子代理或背景命令不會轉成新工作；先讀回目前成果檔案，查明未完成與未知結果，只做剩餘工作，不重播已執行或結果不明的副作用。不建立或恢復原生目標，不重設原目標用量／預算。\n\n本次剩餘工作與交接：\n${receipt.nextInstruction}`;
      // No await between the dispatch boundary and native send: later cancellation cannot promise rollback.
      receipt.sending = true;
      continuationNotice(controller, receipt);
      sendingRooms.add(child);
      const result = await child.send({text, source: 'continuation'});
      if (result?.sent === false && !result.queued)
        throw Object.assign(Error('新聊天室未送出交接。'), {notSent: true});
      if (result?.sent !== true || result.queued || result.steered)
        throw Error('新聊天室未確認收到交接。');
      origin.initialTurnId = child.state.messages?.findLast(m => m.role === 'user')?.turnId ?? null;
      await writeContinuation(origin);
      receipt.status = 'sent';
      await writeContinuation(receipt);
      if (active === controller && !navigating && !closing && !controller.state.queuedMessages?.length) active = child;
    } catch (error) {
      receipt.newThreadId ??= error.createdThreadId ?? child?.state.threadId ?? undefined;
      const confirmedUnsent = !closing && openedChild && (!receipt.sending || error.notSent === true);
      receipt.status =
        !openingChild || error.notCreated === true || confirmedUnsent ? 'cancelled' : 'uncertain';
      if (confirmedUnsent) receipt.started = false;
      receipt.error = `${receipt.newThreadId ? `新聊天室 ${receipt.newThreadId} 已建立；` : receipt.status === 'cancelled' ? '尚未建立新聊天室；' : '換房結果未確認；'}${error.message} 不自動重建或重送。`;
      if (confirmedUnsent && origin)
        await writeContinuation({...origin, started: false}).catch(() => {
          receipt.error += ' 新房未能保存交接取消紀錄。';
        });
      await writeContinuation(receipt).catch(() => {});
    } finally {
      if (child) {
        sendingRooms.delete(child);
        if (child.state.threadId) reindex(child);
        else {
          try {
            await child.close();
            controllers.delete(child);
          } catch {
            /* Keep failed teardown for shutdown. */
          }
        }
        locked.delete(child);
      }
      if (continuations.get(controller) === receipt) continuations.delete(controller);
      if (sourceLocked) locked.delete(controller);
      if (!closing && receipt.mode === 'fresh') controller.scheduleFollowUps?.();
      notifications.resolve();
      continuationNotice(controller, receipt);
    }
  }
  const safelyIdle = async (controller, allowFailed = false, signal) => {
    signal?.throwIfAborted();
    const read = value => abortable(value, signal);
    if (discussion(controller)?.busy || discussion(controller)?.held) return false;
    const idleStatuses = allowFailed
      ? ['ready', 'completed', 'interrupted', 'failed']
      : ['ready', 'completed', 'interrupted'];
    const s = controller.state;
    if (
      !s.threadId ||
      s.busy ||
      s.goalPending ||
      (s.capabilities?.goalContinuesWhileIdle && (s.goalError || ['active', 'unknown'].includes(s.goal?.status))) ||
      s.questions?.length ||
      s.queuedMessages?.length ||
      !idleStatuses.includes(s.status) ||
      s.workerConnection === 'failed' ||
      ['offline', 'error', 'uncertain', 'connecting', 'working'].includes(s.status)
    )
      return false;
    // Release runtime resources, never the saved room. Adapters persist prepared
    // rooms independently of native history before the first submission.
    if (!(await read(listMainSessions(root))).sessions.some(row => row.threadId === s.threadId)) return false;
    const workers = await read(workerRows(controller));
    if (workers.some(workerMayBeLive)) return false;
    if (await read(controller.backgroundCommands?.())) return false;
    if (s.browserAccess?.enabled) {
      // A registered external gateway with no selected mode has never started a
      // browser. Do not confuse that idle state with lost/unavailable control.
      const browser = await read(browserRequest(root, s, s.threadId, '/state'));
      const notStarted = browser?.external === true && browser.browserMode === null;
      if (browser?.busy !== false || (!notStarted && browser?.available !== true) || browser?.recoveryRequired === true)
        return false;
    }
    const finalWorkers = await read(workerRows(controller)),
      latest = controller.state;
    return (
      !discussion(controller)?.busy &&
      !discussion(controller)?.held &&
      !latest.busy &&
      !latest.backgroundWork &&
      !latest.goalPending &&
      !(
        latest.capabilities?.goalContinuesWhileIdle &&
        (latest.goalError || ['active', 'unknown'].includes(latest.goal?.status))
      ) &&
      !latest.questions?.length &&
      !latest.queuedMessages?.length &&
      idleStatuses.includes(latest.status) &&
      latest.workerConnection !== 'failed' &&
      !finalWorkers.some(workerMayBeLive)
    );
  };
  const releaseIdleRooms = async () => {
    if (accountChanging) return;
    const ordered = [...rooms.values()]
      .filter(controller => controller !== active)
      .sort((a, b) => (openedOrder.get(b) ?? 0) - (openedOrder.get(a) ?? 0));
    // Keep the active controller plus the three most recently opened hidden
    // controllers available. Protected/busy rooms may make the pool larger.
    for (const controller of ordered.slice(3)) {
      if (
        closing ||
        navigating ||
        controller === active ||
        locked.has(controller) ||
        continuations.has(controller) ||
        [...openingTasks].some(task => task.controller === controller)
      )
        continue;
      const probe = new AbortController(),
        request = navigationRequest;
      idleProbe = {controller, abort: probe};
      let held = false;
      try {
        // Optional read-only checks never lock navigation. A selection cancels our
        // wait, not the underlying read; late results cannot reach close().
        if (
          !(await safelyIdle(controller, false, probe.signal)) ||
          probe.signal.aborted ||
          accountChanging ||
          !controllers.has(controller) ||
          closing ||
          navigating ||
          controller === active ||
          request !== navigationRequest ||
          locked.has(controller) ||
          continuations.has(controller) ||
          [...openingTasks].some(task => task.controller === controller)
        )
          continue;
        idleProbe = null;
        locked.add(controller);
        held = true;
        const id = controller.state.threadId;
        await controller.close();
        // A pure view selection may have arrived while close was already running.
        // Keep its owner visible; a later open can resume the now-offline room.
        if (controller !== active) {
          if (rooms.get(id) === controller) rooms.delete(id);
          controllers.delete(controller);
          openedOrder.delete(controller);
        }
      } catch {
        /* Keep failed or uncertain teardown registered for shutdown retry. */
      } finally {
        if (idleProbe?.abort === probe) idleProbe = null;
        if (held) locked.delete(controller);
      }
    }
  };
  const loadRoom = async (data, operation) => {
    const abort = operation.abort;
    let candidate, existing;
    const showHistory = async history => {
      abort.signal.throwIfAborted();
      await loadDiscussion(candidate ?? existing, history);
      abort.signal.throwIfAborted();
      const d = discussions.get(history.threadId);
      operation.history = {...history, messages: d ? d.project(history.messages ?? []) : history.messages};
      if (pendingView?.operation === operation) {
        pendingView = {record: operation.record, operation, history: operation.history};
        onChange();
      }
    };
    try {
      const saved = data.threadId ? (await listMainSessions(root, {threadId: data.threadId})).sessions[0] : null;
      if (data.threadId && !saved) throw Error('只能開啟 K 清單中的對話。');
      if (saved && saved.model !== data.model) throw Error('對話設定已更新，請重新整理清單。');
      operation.record = saved ?? data;
      if (pendingView?.operation === operation) {
        pendingView = {record: operation.record, operation};
        onChange();
      }
      existing = data.threadId ? rooms.get(data.threadId) : null;
      operation.controller = existing;
      if (existing) {
        const s = existing.state;
        const configure = ['accessMode', 'effort', 'workerPolicy'].some(key => data[key] !== undefined);
        if (locked.has(existing)) {
          if (configure) throw Error('此聊天室正在更新，請稍候。');
          return {controller: existing, result: {threadId: s.threadId}};
        }
        // Selecting a room must not try to reopen its unresolved process before the user can stop it.
        const reconnectOfflineCodex = s.status === 'offline' && usesCodexCore(s.provider);
        if (!configure && !reconnectOfflineCodex && (s.backgroundWork || (s.workers ?? []).some(ownedCommand)))
          return {controller: existing, result: {threadId: s.threadId}};
        let recover = s.workerConnection === 'failed' || ['offline', 'error', 'uncertain'].includes(s.status);
        if (s.browserAccess?.enabled && !s.busy && !s.questions?.length) {
          try {
            recover ||= (await browserRequest(root, s, s.threadId, '/state')).recoveryRequired === true;
          } catch {
            /* Missing browser endpoint alone is not proof of a failed native host. */
          }
        }
        if (configure || recover) noDiscussion(existing);
        if ((recover || configure) && !s.busy && !s.questions?.length) {
          locked.add(existing);
          try {
            await showHistory(projected(existing));
            await existing.open(data, {signal: abort.signal, onHistory: showHistory});
            abort.signal.throwIfAborted();
          } finally {
            // A failed reconnect may have restored part of the history without notifying.
            markHistory(existing);
            locked.delete(existing);
          }
        } else if (configure) throw Error('此聊天室仍在處理，不能同時變更執行設定。');
        abort.signal.throwIfAborted();
        return {controller: existing, result: {threadId: s.threadId}};
      }
      abort.signal.throwIfAborted();
      candidate = create();
      operation.controller = candidate;
      await candidate.selectWorkspace({path: saved?.workspace ?? data.workspace ?? active.state.workspace ?? root});
      abort.signal.throwIfAborted();
      const result = await candidate.open(data, {signal: abort.signal, onHistory: showHistory});
      abort.signal.throwIfAborted();
      if (!candidate.state.threadId) throw Error('原生對話尚未建立，未切換聊天室。');
      reindex(candidate);
      await loadDiscussion(candidate);
      abort.signal.throwIfAborted();
      const receipt = await readContinuation(candidate.state.threadId);
      if (receipt && receipt.kind !== 'origin') {
        if (['pending', 'creating', 'created'].includes(receipt.status)) {
          receipt.status = receipt.status === 'pending' ? 'cancelled' : 'uncertain';
          receipt.error = '前次換房在程式關閉前未確認完成；不自動建立或重送。';
          await writeContinuation(receipt);
        }
        continuationNotice(candidate, receipt);
      }
      return {controller: candidate, result};
    } catch (error) {
      if (candidate) {
        try {
          await candidate.close();
          controllers.delete(candidate);
          if (rooms.get(candidate.state.threadId) === candidate) rooms.delete(candidate.state.threadId);
        } catch {
          /* Retain failed teardown for explicit backend shutdown. */
        }
      }
      throw error;
    }
  };
  // A room that is not open is opened in the background; the person's selected room does not change.
  const openInBackground = async (threadId, session) => {
    requireAccountStable();
    let controller = rooms.get(threadId);
    if (controller) {
      if (controller !== ownRoom(threadId)) throw Error('此聊天室正在建立分支，請稍候。');
      return controller;
    }
    let operation = openingRooms.get(threadId);
    if (!operation) {
      const data = {threadId, model: session.model};
      operation = {abort: new AbortController(), record: data};
      openingRooms.set(threadId, operation);
      openingTasks.add(operation);
      operation.promise = loadRoom(data, operation).finally(() => {
        openingTasks.delete(operation);
        if (openingRooms.get(threadId) === operation) openingRooms.delete(threadId);
      });
    }
    controller = (await operation.promise).controller;
    openedOrder.set(controller, ++openSequence);
    releasing = releasing.then(releaseIdleRooms);
    return controller;
  };
  // A new room for the voice secretary: made like the person's new chat, but the shown room and page never change.
  // A room exists once it is saved in K's list, which the native core may do before the controller shows its id
  // (a provider switch still pending when the open fails). So a failure is "not created" only when the list was
  // fully readable both times and provably gained no room; anything else is unknown. A new record in the list is
  // never taken as this room: the person or another room may have opened one at the same moment.
  const createInBackground = async ({workspace, model, effort, accessMode, title}) => {
    requireAccountStable();
    const notCreated = message => Object.assign(Error(message), {notCreated: true});
    if (closing) throw notCreated('K 正在關閉。');
    const listed = async () => {
      const {sessions, unreadable} = await listMainSessions(root);
      return {ids: new Set(sessions.map(s => s.threadId)), sessions, unreadable};
    };
    let before;
    try {
      before = await listed();
    } catch (error) {
      throw notCreated(`讀不到聊天室清單，未建立：${error.message}`);
    }
    // close() may have finished while the list was read; never open a room it will not close.
    if (closing) throw notCreated('K 正在關閉。');
    // The owner said this permission aloud and confirmed the read-back; that is the confirmation the picker asks for.
    requireAccountStable();
    const data = {workspace, model, effort, accessMode, permissionConfirmed: true},
      operation = {abort: new AbortController(), record: data};
    openingTasks.add(operation);
    let controller;
    try {
      operation.promise = loadRoom(data, operation);
      ({controller} = await operation.promise);
    } catch (error) {
      const createdThreadId = operation.controller?.state.threadId || undefined;
      let after;
      try {
        after = await listed();
      } catch {
        /* Unreadable list: unknown. */
      }
      const none =
        !createdThreadId &&
        !before.unreadable &&
        after &&
        !after.unreadable &&
        after.sessions.every(s => before.ids.has(s.threadId));
      throw Object.assign(Error(error.message), createdThreadId ? {createdThreadId} : none ? {notCreated: true} : {});
    } finally {
      openingTasks.delete(operation);
    }
    openedOrder.set(controller, ++openSequence);
    releasing = releasing.then(releaseIdleRooms);
    // The cores name an untitled room after its first message; a name given here comes first. A failed rename
    // leaves the room as it is.
    if (title?.trim() && !controller.state.title)
      await controller.metadata({threadId: controller.state.threadId, title: title.trim()}).catch(() => {});
    return {threadId: controller.state.threadId, title: controller.state.title || ''};
  };
  // A due schedule reaches its room like a person's send: queued while busy, never resent when uncertain.
  const sendScheduled = async ({threadId, text, onVoiceTurn}, source = 'schedule') => {
    const notSent = message => Object.assign(Error(message), {notSent: true});
    if (closing) throw notSent('K 正在關閉。');
    const session = (await listMainSessions(root, {threadId})).sessions[0];
    if (!session || session.archived)
      throw Object.assign(notSent(session ? '聊天室已封存。' : '找不到目標聊天室。'), {noNote: true});
    // close() may have finished while the session list was read; never open a room it will not close.
    if (closing) throw notSent('K 正在關閉。');
    let controller;
    try {
      controller = await openInBackground(threadId, session);
    } catch (error) {
      throw notSent(`背景開啟聊天室失敗：${error.message}`);
    }
    const d = discussion(controller);
    if (locked.has(controller) || d?.busy || d?.held || continuations.has(controller))
      throw notSent('聊天室正在更新、討論中或有未結束的換房交接。');
    // A scheduled or relayed message cannot select a local native command or interject as the user.
    return api.send({threadId, text, source, ...(onVoiceTurn ? {onVoiceTurn} : {})});
  };
  const deliverScheduled = async item => {
    try {
      const result = await sendScheduled(item);
      if (result?.sent === false && !result.queued) throw Object.assign(Error('訊息未送出。'), {notSent: true});
      return result;
    } catch (error) {
      if (!error.noNote)
        await roomNotes
          .add(item.threadId, {
            fromThreadId: 'k-schedule',
            fromTitle: 'K 定時排程',
            fromProvider: null,
            text: `排程「${item.title}」原定 ${item.scheduledLabel}，${error.notSent === true ? '未送出' : '送出狀態不明、未重送'}：${error.message}`
          })
          .catch(() => {});
      throw error;
    }
  };
  // The voice secretary relays through the same send path; its result wording and notes live in its module.
  let voiceRevision = 0;
  // The secretary's room tools, shared with the external assistants; fromThreadId/fromTitle name who left a note.
  const secretaryRooms = (fromThreadId, fromTitle) => ({
    list: async () => (await roomTools.list()).rooms,
    session: async threadId => (await listMainSessions(root, {threadId})).sessions[0] ?? null,
    async read(threadId) {
      if (closing) throw Error('K 正在關閉。');
      const session = (await listMainSessions(root, {threadId})).sessions[0];
      if (!session || session.archived) throw Error('找不到這個聊天室或已封存。');
      return projected(await openInBackground(threadId, session));
    },
    peek: threadId => (ownRoom(threadId) ? projected(ownRoom(threadId)) : null),
    send: item => sendScheduled(item, fromThreadId === 'k-voice-secretary' ? 'voice' : 'external'),
    create: createInBackground,
    workspaces: async () => (await listProjects(root, (await listMainSessions(root)).sessions)).projects,
    models: async () => (await api.models()).models,
    note: (threadId, text) => roomNotes.add(threadId, {fromThreadId, fromTitle, fromProvider: null, text})
  });
  // A short-lived reference to one live turn, never a room-wide permission. Do not
  // reopen a room or send to a later turn if a voice command arrives late.
  function currentVoiceWork(id) {
    const c = ownRoom(id);
    if (c && !c.state.busy) voiceWork.delete(c);
    if (!c || closing || accountChanging || locked.has(c) || continuations.has(c) ||
        discussion(c)?.busy || discussion(c)?.held) return null;
    const s = c.state, run = c.runningWorkId;
    if (!run || !s.busy || s.status !== 'working' || s.threadId !== id) return null;
    let work = voiceWork.get(c);
    if (work?.run !== run || work.threadId !== id) {
      work = {run, threadId: id, id: randomUUID(), requests: new Set()};
      voiceWork.set(c, work);
    }
    return work;
  }
  async function controlVoiceWork({threadId, workId, action, text, request, source}) {
    const reject = message => Object.assign(Error(message), {notSent: true});
    const work = currentVoiceWork(threadId);
    if (!work || work.id !== workId) throw reject('該房工作已結束或變更，未執行。請勿自動改送下一份工作。');
    const c = target({threadId}, {allowSending: true});
    if (work.requests.has(request)) throw reject('這次語音指令已受理過，不重送。');
    work.requests.add(request);
    const current = () => currentVoiceWork(threadId) === work && !work.stopping &&
      options.componentEnabled?.('voiceControl') === true &&
      options.componentEnabled?.(source === 'gpt' ? 'gptSecretary' : 'emma') === true;
    if (action === 'stop') {
      if (work.stopping) throw reject('該次工作已要求停止。');
      work.stopping = true;
      // Same synchronous entry as the person's stop, including browser cancellation,
      // native interrupt and queue pause.
      const result = await api.stop({threadId});
      return result?.stopRequested === true || result?.stopped === true;
    }
    if (!current() || c.state.questions?.length || c.state.goalPending || c.state.capabilities?.steer === false)
      throw reject('該房目前無法接收更正，沒有排隊。');
    const result = await c.steer({threadId, text, source: 'voice'}, () =>
      current() && !c.state.questions?.length && !c.state.goalPending);
    return result?.steered === true;
  }
  function relayedWorkId(threadId, run) {
    try {
      const work = currentVoiceWork(threadId);
      if (work && work.run === run) return work.id;
    } catch { /* A failed status read cannot undo an accepted send. */ }
  }
  voiceSecretary = createVoiceSecretary({
    enabled: (source = 'emma') => options.componentEnabled?.(source === 'gpt' ? 'gptSecretary' : 'emma') !== false,
    root,
    connections: discussionApi,
    allowControl: () => options.componentEnabled?.('voiceControl') === true,
    rooms: {
      ...secretaryRooms('k-voice-secretary', 'K 語音秘書'),
      async sendRelay(item) {
        let receipt;
        const result = await sendScheduled({...item, onVoiceTurn(run, turnId) {
          receipt = {run, turnId};
        }}, 'voice');
        if (result?.queued) return {queued: true, id: result.id};
        if (result?.sent !== true || !receipt?.turnId) return {sent: result?.sent};
        return {sent: true, turnId: receipt.turnId, workId: relayedWorkId(item.threadId, receipt.run)};
      },
      workId: id => currentVoiceWork(id)?.id,
      control: controlVoiceWork
    },
    onChange: () => {
      voiceRevision++;
      if (!closing) onChange();
    }
  });
  // External assistants (外接助理, e.g. Muse) reach the same tools through K's MCP entry, each under its own
  // relay label and log, outside the secretary room: no room page, no notes (they keep their own memory).
  const externalAssistant = name => {
    if (!externalAssistants.has(name))
      externalAssistants.set(
        name,
        createVoiceSecretary({
          root,
          rooms: secretaryRooms(`k-external-assistant:${name}`, name),
          logFile: path.join('.runtime', 'external-assistants', `${name}.jsonl`),
          relayLabel: `${name} 轉達`,
          relayNote: `${name} 的轉達`
        })
      );
    return externalAssistants.get(name);
  };
  // The schedule page refetches when this changes instead of polling.
  let scheduleRevision = 0;
  roomSchedules = createRoomSchedules({
    root,
    deliver: deliverScheduled,
    listSessions: listMainSessions,
    ...scheduleClock,
    onChange: () => {
      scheduleRevision++;
      if (!closing) onChange();
    }
  });

  const api = {
    // Internal handle for tests and diagnostics; AI tools reach schedules through roomTools.
    schedules: roomSchedules,
    voice: voiceSecretary,
    externalAssistant,
    concurrentConversations: true,
    async withAccountChange(provider, change) {
      requireAccountStable();
      accountChanging = true;
      const requireIdle = () => {
        if (
          closing ||
          navigating ||
          openingTasks.size ||
          locked.size ||
          continuationTasks.size ||
          continuations.size ||
          [...discussions.values()].some(d => d.busy || d.held) ||
          [...controllers].some(c => {
            const s = c.state;
            return (
              s.busy ||
              s.goalPending ||
              s.questions?.length ||
              s.queuedMessages?.length ||
              ['connecting', 'working', 'uncertain'].includes(s.status) ||
              s.workerConnection === 'failed' ||
              ['active', 'unknown'].includes(s.goal?.status) ||
              (s.workers ?? []).some(w => w.executionUnowned !== true && workerMayBeLive(w))
            );
          })
        )
          throw Error('還有工作、待確認事項或子代理，請等結束後再登出。');
      };
      try {
        await releasing;
        requireIdle();
        if (await api.backgroundCommands()) throw Error('還有背景命令執行中，請等結束後再登出。');
        for (const c of controllers) {
          const rows = await c.workers();
          if (rows.some(w => w.executionUnowned !== true && workerMayBeLive(w)))
            throw Error('子代理狀態尚未確認結束，請等結束後再登出。');
        }
        requireIdle();
        // Release idle native clients so an in-memory token cannot outlive explicit logout.
        for (const c of controllers) {
          requireIdle();
          if (c === catalog || modelProvider(c.state.model) === provider) await c.close();
        }
        requireIdle();
        // Drain the old account's quota read before logout. A slow sidebar refresh must
        // not republish its result after the account changes.
        await catalog.clearQuota?.(provider);
        usageRevision++;
        sharedUsage = {...sharedUsage, [provider]: {status: 'unavailable', windows: [], checkedAt: null}};
        requireIdle();
        const result = await change();
        onChange();
        return result;
      } finally {
        accountChanging = false;
      }
    },
    // Internal invalidation token, not user data. In-place native updates advance
    // their own room; background updates do not dirty the selected transcript.
    get historyVersion() {
      return pendingView ?? historyVersions.get(active) ?? active;
    },
    async backgroundCommands() {
      let count = 0;
      const unconfirmedRooms = [];
      for (const controller of controllers) {
        try {
          const terminals = (await controller.backgroundCommands?.()) ?? 0;
          const s = controller.state;
          count += Math.max(terminals + (s.workers ?? []).filter(ownedCommand).length, s.backgroundWork ? 1 : 0);
        } catch {
          unconfirmedRooms.push(activity(controller));
        }
      }
      if (unconfirmedRooms.length) throw Object.assign(Error('部分聊天室的背景命令狀態未確認。'), {unconfirmedRooms});
      return count;
    },
    get discussionBusy() {
      return locked.size > 0 || [...discussions.values()].some(d => d.busy || d.held);
    },
    get state() {
      const s = projected(active),
        view = pendingView ? conversationPreview(pendingView.record, pendingView.history) : null;
      return {
        ...s,
        ...view,
        connectionOpening: !!pendingView,
        usage: {...s.usage, ...sharedUsage, ...(options.officialGeminiAccount ? {gemini: options.officialGeminiAccount.quota} : {})},
        conversationActivity: [...rooms.values()].map(activity),
        workerActivity: workerActivity(),
        workerDetails: workerDetails(),
        completionAttention: attention.state,
        scheduleRevision,
        voiceRevision
      };
    },
    markViewed(data) {
      const changed = attention.markViewed(data);
      if (changed) onChange();
      return {viewed: changed};
    },
    async sessions() {
      const result = await listMainSessions(root);
      return {
        ...result,
        sessions: result.sessions.map(row => {
          // Projecting a forking room onto its source row would list the branch twice.
          const controller = ownRoom(row.threadId);
          return controller
            ? {
                ...row,
                ...activity(controller),
                title: controller.state.title ?? row.title,
                model: controller.state.model
              }
            : row;
        })
      };
    },
    models: threadId => catalog.models(threadId && active.state.threadId === threadId ? active.state.model : null),
    async usage(refresh = false) {
      if (accountChanging) return api.state.usage;
      const revision = usageRevision;
      // The voice secretary's monthly estimate rides along with the quotas; it never blocks or fails them.
      const [shared, emma] = await Promise.all([catalog.usage(refresh), options.componentEnabled?.('emma') === false ? null : voiceSecretary.monthCost().catch(() => null)]);
      if (revision !== usageRevision || accountChanging) return api.state.usage;
      sharedUsage = {...shared, emma};
      onChange();
      return api.state.usage;
    },
    async open(data = {}) {
      requireAccountStable();
      if (closing) throw Error('K 正在關閉。');
      if (navigating) throw Error('正在更新聊天室，請稍候。');
      let operation = data.threadId ? openingRooms.get(data.threadId) : null;
      if (operation && ['accessMode', 'effort', 'workerPolicy'].some(key => data[key] !== undefined))
        throw Error('此聊天室正在連線，不能同時變更執行設定。');
      const request = ++navigationRequest;
      idleProbe?.abort.abort(new DOMException('已讓路給聊天室切換。', 'AbortError'));
      if (!operation) {
        operation = {abort: new AbortController(), record: data};
        if (data.threadId) openingRooms.set(data.threadId, operation);
        openingTasks.add(operation);
        operation.promise = loadRoom(data, operation).finally(() => {
          openingTasks.delete(operation);
          if (openingRooms.get(data.threadId) === operation) openingRooms.delete(data.threadId);
        });
      }
      pendingView = {record: operation.record, history: operation.history, operation};
      onChange();
      try {
        const {controller, result} = await operation.promise;
        if (request === navigationRequest && !closing) {
          active = controller;
          const s = controller.state;
          if (data.threadId && usesCodexCore(s.provider) && !s.busy)
            void Promise.resolve().then(() => controller.backgroundCommands?.()).catch(() => {});
        }
        openedOrder.set(controller, ++openSequence);
        releasing = releasing.then(releaseIdleRooms);
        return request === navigationRequest ? result : {...result, superseded: true};
      } finally {
        if (request === navigationRequest) pendingView = null;
        onChange();
      }
    },
    async selectWorkspace(data) {
      // Workspace selection only prepares an empty view; it never repurposes a
      // controller that still owns a conversation, approvals, workers or a queue.
      focusLock();
      ++navigationRequest;
      pendingView = null;
      const candidate = create();
      try {
        const result = await candidate.selectWorkspace(data);
        const old = active;
        if (old !== catalog && !old.state.threadId) {
          await old.close();
          controllers.delete(old);
        }
        active = candidate;
        return result;
      } catch (error) {
        await candidate.close().catch(() => {});
        controllers.delete(candidate);
        throw error;
      } finally {
        focusDone();
      }
    },
    async fork(data) {
      focusLock();
      let controller, previousId;
      try {
        controller = target(data);
        previousId = controller.state.threadId;
        noDiscussion(controller);
        discussionNotices.delete(controller);
        if (discussion(controller)?.messages.some(m => m.id === data.messageId))
          throw Error('這則是共用討論紀錄，不是單一原生分支點；請從一般回覆建立分支。');
        if (controller !== active) throw Error('請先切回要分支的聊天室。');
        ++navigationRequest;
        pendingView = null;
        locked.add(controller);
        // Native fork requires a settled source. The existing adapter enforces that
        // invariant and never interrupts a background conversation to create it.
        return await controller.fork(data);
      } finally {
        if (controller) {
          reindex(controller, previousId);
          locked.delete(controller);
        }
        focusDone();
      }
    },
    async metadata(data) {
      focusLock();
      try {
        if (openingRooms.has(data.threadId)) throw Error('此聊天室正在連線，請稍候再更新。');
        const controller = rooms.get(data.threadId) ?? active;
        if (data.archived) noDiscussion(controller);
        const result = await controller.metadata(data);
        if (data.archived) {
          attention.forget(data.threadId);
          for (const relays of [voiceSecretary, ...externalAssistants.values()]) void relays.archived(data.threadId).catch(() => {});
        }
        return result;
      } finally {
        focusDone();
      }
    },
    async moveWorkspace(data) {
      focusLock();
      let controller;
      try {
        if (openingRooms.has(data.threadId)) throw Error('此聊天室正在連線，請稍候再移動。');
        const saved = (await listMainSessions(root, {threadId: data.threadId})).sessions.find(
          s => s.threadId === data.threadId && !s.archived
        );
        if (!saved) throw Error('請指定清單中未封存的聊天室。');
        ++navigationRequest;
        pendingView = null;
        controller = rooms.get(data.threadId);
        if (controller && locked.has(controller)) throw Error('此聊天室正在更新，請稍候。');
        if (!controller) {
          controller = create();
          try {
            await controller.selectWorkspace({path: saved.workspace});
            await controller.open({threadId: saved.threadId, model: saved.model});
            await loadDiscussion(controller);
            reindex(controller);
          } catch (error) {
            try {
              await controller.close();
              controllers.delete(controller);
            } catch {
              /* Keep failed teardown registered for explicit shutdown. */
            }
            throw error;
          }
        }
        locked.add(controller);
        noDiscussion(controller);
        if (!(await safelyIdle(controller, true)))
          throw Error('聊天室仍有工作、待送訊息或瀏覽器操作，請先結束再移動。');
        const result = await controller.moveWorkspace(data);
        active = controller;
        openedOrder.set(controller, ++openSequence);
        return result;
      } finally {
        if (controller) locked.delete(controller);
        focusDone();
      }
    },
    async deleteArchived(data = {}) {
      focusLock();
      const held = [];
      try {
        if (data.confirmed !== true) throw Error('必須明確確認刪除。');
        if (
          !Array.isArray(data.threadIds) ||
          !data.threadIds.length ||
          data.threadIds.length > 500 ||
          new Set(data.threadIds).size !== data.threadIds.length ||
          data.threadIds.some(id => typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id))
        )
          throw Error('請指定互不重複的有效聊天室 ID。');
        if (data.threadIds.some(id => openingRooms.has(id))) throw Error('目標聊天室正在連線，請稍候再刪除。');
        const saved = (await listMainSessions(root)).sessions;
        for (const id of data.threadIds ?? []) {
          const controller = rooms.get(id);
          if (!controller || controller === active || !saved.find(row => row.threadId === id)?.archived) continue;
          const s = controller.state;
          noDiscussion(controller);
          if (s.busy || s.questions?.length || s.queuedMessages?.length || locked.has(controller))
            throw Error('背景聊天室仍有工作、待確認或待送訊息，不能刪除。');
          locked.add(controller);
          held.push(controller);
          const rows = await controller.workers();
          if (
            controller.state.busy ||
            rows.some(
              row => row.settled === false || ['running', 'starting', 'pending', 'unresolved'].includes(row.status)
            )
          )
            throw Error('背景子代理工作尚未結束，不能刪除。');
          await controller.close();
          rooms.delete(id);
          controllers.delete(controller);
        }
        const result = await deleteArchived({
          root,
          threadIds: data.threadIds,
          confirmed: data.confirmed,
          currentThreadId: active.state.threadId
        });
        for (const id of result.deletedIds) discussions.delete(id);
        return result;
      } finally {
        for (const controller of held) locked.delete(controller);
        focusDone();
      }
    },
    directories(parent) {
      return active.directories(parent);
    },
    attachmentFile(id, context) {
      return target(context).attachmentFile(id);
    },
    attachmentSource(id, context) {
      return target(context).attachmentSource(id, context);
    },
    artifact(name, context) {
      return target(context).artifact(name);
    },
    artifactSource(name, context) {
      return target(context).artifactSource(name);
    },
    messageFile(href, context) {
      return readNativeMessageFile(projected(target(context)), href);
    },
    // Resolve an exact native link for desktop reveal or a streamed HTTP response; never expose the path alone.
    messageFilePath(href, context) {
      return resolveNativeMessageFile(projected(target(context)), href);
    },
    async close() {
      closing = true;
      ++navigationRequest;
      pendingView = null;
      idleProbe?.abort.abort(new DOMException('K 正在關閉。', 'AbortError'));
      for (const controller of continuations.keys())
        await cancelContinuation(controller, 'K 已關閉，未建立接續聊天室。').catch(() => {});
      await Promise.all([...continuationTasks]);
      // A controller still opening may create its native host after close() runs.
      // Settle that already accepted navigation before collecting every owner.
      for (const operation of openingTasks) operation.abort.abort(new DOMException('已取消連線。', 'AbortError'));
      await Promise.allSettled([...openingTasks].map(operation => operation.promise));
      await navigationSettled;
      await releasing;
      const stopped = await Promise.allSettled([...discussions.values()].map(d => d.close()));
      if (stopped.some(result => result.status === 'rejected')) {
        closing = false;
        throw Error('部分討論未確認關閉，原生聊天室尚未關閉。');
      }
      const results = await Promise.allSettled([...controllers].map(controller => controller.close()));
      const failed = results.filter(result => result.status === 'rejected');
      if (failed.length) {
        closing = false;
        throw new AggregateError(
          failed.map(result => result.reason),
          '部分聊天室尚未確認關閉，請查明後再試。'
        );
      }
      // Stopped only once every room closed, so a failed close keeps schedules running.
      await roomSchedules.close();
      await Promise.all([voiceSecretary, ...externalAssistants.values()].map(relays => relays.close()));
      rooms.clear();
      controllers.clear();
    }
  };
  // Resolve the person's discussion settings before anything is sent, so a bad setting fails their message.
  const discussionSettings = async (controller, settings) => {
    const s = controller.state;
    if (!discussionModes[settings?.mode]) throw Error('討論模式無效。');
    // Grok and the DeepSeek core are not discussion participants yet (no read-only participant entry);
    // DeepSeek can still join a discussion through its API connection.
    // The room's own model always hosts, even when its AI is no longer a selected component.
    const rows = (await catalog.models(s.threadId ? s.model : undefined)).models.filter(
      model => !['gemma', 'grok', 'deepseek'].includes(modelProvider(model.model))
    );
    const choose = choice => {
      const model = rows.find(m => m.model === choice.model && m.available !== false);
      if (!model) throw Error('參與模型目前不在可用原生清單，未換模。');
      const effort = choice.effort || model.defaultReasoningEffort || null,
        efforts = (model.supportedReasoningEfforts ?? []).map(x => (typeof x === 'string' ? x : x.reasoningEffort));
      if (effort && !efforts.includes(effort)) throw Error('參與模型不支援所選推理程度。');
      return {
        model: model.model,
        displayName: model.displayName,
        effort,
        ...(model.nativeModels ? {nativeModels: model.nativeModels} : {})
      };
    };
    if (!Array.isArray(settings.participants) || settings.participants.length < 2)
      throw Error('請選擇至少兩個參與者。');
    const participants = await Promise.all(
      settings.participants.map(async (p, i) => {
        if (p.route && p.route !== 'api') throw Error('討論參與者路線無效。');
        if (p.route === 'api' && (!discussionApi || options.componentEnabled?.('api') === false)) throw Error('API 諮詢模型未選為元件或尚未接通。');
        if (p.route !== 'api' && options.componentEnabled?.(modelProvider(p.model)) === false)
          throw Error('請先在「設定 → 元件」選取參與討論的核心。');
        return {...(p.route === 'api' ? await discussionApi.resolve(p) : choose(p)), id: `p${i + 1}`};
      })
    );
    return {
      mode: settings.mode,
      includeContext: settings.includeContext !== false,
      participants,
      facilitator: {...choose({model: s.model, effort: s.effort}), id: 'host'}
    };
  };
  // Starts a discussion from a brief the main model wrote; `settings` may be raw or already resolved.
  api.discussionStart = async ({threadId, text, brief, settings}) => {
    const controller = target({threadId}),
      s = controller.state;
    noDiscussion(controller);
    locked.add(controller);
    try {
      if (!settings?.facilitator) settings = await discussionSettings(controller, settings);
      if (!(await safelyIdle(controller, true)))
        throw Error('請先結束或查明這個聊天室的原工作、核准與待送訊息，再開始討論。');
      await loadDiscussion(controller);
      const source = discussion(controller).project(s.messages ?? []),
        attachments = [];
      if (settings.includeContext)
        for (const id of new Set(source.flatMap(m => (m.attachments ?? []).map(a => a.id)))) {
          const a = await messageAttachment(s, id);
          if (!a.textPath) {
            attachments.push({...a, text: null, warning: '本次未帶入原始圖片／影音內容，不能宣稱看過。'});
            continue;
          }
          const content = await readPresentedFile(a.workspace, a.textPath);
          attachments.push({...a, text: content.bytes.toString('utf8')});
        }
      return discussion(controller).start({
        mode: settings.mode,
        text,
        brief,
        participants: settings.participants,
        facilitator: settings.facilitator,
        workspace: s.workspace,
        attachments,
        afterMessageId: s.messages?.at(-1)?.id ?? null
      });
    } finally {
      locked.delete(controller);
    }
  };
  // One look per armed turn: when it ends, a reply ending in the start mark begins the discussion with the brief.
  const checkArmedDiscussion = async controller => {
    const armed = armedDiscussions.get(controller),
      s = controller.state;
    if (!armed || s.busy || ['working', 'connecting'].includes(s.status)) return;
    armedDiscussions.delete(controller);
    const reply = (s.messages ?? [])
      .slice(armed.after)
      .reverse()
      .find(m => m.role === 'assistant' && !m.partial && !m.streaming);
    const text = typeof reply?.text === 'string' ? reply.text : '';
    if (['failed', 'interrupted', 'uncertain'].includes(s.status) || !DISCUSSION_MARK.test(text)) return;
    try {
      const brief = text.replace(DISCUSSION_MARK, '').trim();
      if (!brief) throw Error('主模型沒有寫出任務書。');
      await api.discussionStart({threadId: s.threadId, text: armed.text, brief, settings: armed.settings});
    } catch (error) {
      discussionNotices.set(controller, `討論未開始：${error.message}`);
      onChange();
    }
  };
  api.discussionMessage = data => {
    const c = target(data);
    if (!discussion(c)) throw Error('這個聊天室沒有進行中的討論。');
    return discussion(c).interject(data);
  };

  for (const method of [
    'send',
    'steer',
    'queue',
    'goal',
    'upload',
    'selectModel',
    'review',
    'fuzzyFileSearch',
    'roomNote'
  ])
    api[method] = data => target(data)[method](data);
  // A fresh target can ask a question before its first delivery receipt.
  // Only the owning controller can resolve an existing question.
  api.answer = data => target(data, {allowSending: true}).answer(data);
  for (const method of ['steer', 'queue', 'goal', 'selectModel', 'review']) {
    const original = api[method];
    api[method] = data => {
      noDiscussion(target(data));
      return original(data);
    };
  }
  // Once accepted, a fresh room owns its first instruction. Follow-ups belong to the
  // source queue, including when the composer normally steers the running turn.
  const queueDuringHandoff = (source, data, discussionMode) => {
    requireAccountStable();
    const pending = continuations.get(source);
    if (pending.sending && !source.enqueueFollowUp) throw dispatchError(pending);
    if (closing || !source.enqueueFollowUp || discussionMode ||
        (data.accessMode && data.accessMode !== source.state.accessMode))
      throw Object.assign(Error('新房交接中，這則訊息尚未送出，草稿已保留。'), {notSent: true});
    return source.enqueueFollowUp(data);
  };
  api.send = async ({discussion: armedSettings, ...data}) => {
    const source = rooms.get(data?.threadId);
    if (holdingInput(source)) return queueDuringHandoff(source, data, armedSettings?.mode);
    if (source && continuations.has(source)) await cancelContinuation(source, '收到新的真人訊息，已取消先前換房要求。');
    const c = target(data);
    noDiscussion(c);
    continuationStates.delete(c);
    discussionNotices.delete(c);
    const settings = armedSettings?.mode ? await discussionSettings(c, armedSettings) : null;
    // Settings arm only a turn this message starts; a message that would wait in the queue cannot carry them.
    if (settings && (c.state.busy || c.state.queuedMessages?.length))
      throw Object.assign(Error('主模型正在回答；附討論設定的訊息不能排隊，請等這一輪結束再送。草稿已保留。'), {
        notSent: true
      });
    if (settings) await loadDiscussion(c);
    const d = discussion(c);
    requireAccountStable();
    if (!d) return c.send(data);
    locked.add(c);
    sendingRooms.add(c);
    let armed = false;
    try {
      const after = c.state.messages?.length ?? 0;
      const result = await c.send({...data, ...(settings ? {discussionNote: discussionNote(settings)} : {})});
      if (result.sent !== false && !result.queued && !result.steered) {
        // A message that starts a new turn replaces any earlier armed turn; a queued addition keeps it.
        armedDiscussions.delete(c);
        if (settings) {
          armedDiscussions.set(c, {settings, text: data.text, after});
          armed = true;
        }
      }
      return result;
    } finally {
      sendingRooms.delete(c);
      locked.delete(c);
      // A turn that already ended is checked now; otherwise the room's next change will check it.
      if (armed) void checkArmedDiscussion(c);
    }
  };
  api.uploadStream = (data, stream) => target(data).uploadStream(data, stream);
  for (const method of ['compact', 'workers']) api[method] = data => target(data)[method]();
  const compact = api.compact;
  api.compact = data => {
    noDiscussion(target(data));
    return compact(data);
  };
  api.stop = async data => {
    if (data?.runId !== undefined) {
      const c = target(data);
      if (!discussion(c)) throw Error('討論場次已過期；未停止一般工作。');
      return discussion(c).stop(data);
    }
    if (data?.cancelOpening === true) {
      const operation = pendingView?.operation;
      ++navigationRequest;
      pendingView = null;
      idleProbe?.abort.abort(new DOMException('已取消連線。', 'AbortError'));
      if (operation) {
        operation.abort.abort(new DOMException('已取消連線。', 'AbortError'));
        await operation.promise.catch(() => {});
      }
      onChange();
      return {cancelled: true};
    }
    if (data?.backgroundOnly === true) {
      const c = target(data);
      const beforeStop = () => {
        const s = activity(c);
        if (rooms.get(data.threadId) !== c || s.threadId !== data.threadId || s.busy ||
            discussion(c)?.held || continuations.has(c) || (!s.backgroundWork && !s.pendingWorkers))
          throw Error('聊天室工作狀態已改變，請重新確認後再停止。');
      };
      beforeStop();
      locked.add(c);
      try {
        return await c.stop(beforeStop);
      } finally {
        locked.delete(c);
        onChange();
      }
    }
    const source = rooms.get(data?.threadId),
      pending = source && continuations.get(source);
    if (source && accepting.has(source)) stopEpochs.set(source, (stopEpochs.get(source) ?? 0) + 1);
    if (pending) {
      if (pending.sending) throw dispatchError(pending);
      const onlyHandoff = locked.has(source) && !source.state.busy;
      const cancelled = cancelContinuation(source, '本人停止工作，換房要求已取消。', !onlyHandoff);
      if (onlyHandoff) {
        await cancelled;
        return {cancelled: true, continuationCancelled: true};
      }
      const [result] = await Promise.all([source.stop(), cancelled]);
      return result;
    }
    const c = target(data, {allowSending: true});
    const d = discussion(c);
    if (d?.busy) throw Error('停止討論須指定目前場次。');
    if (d?.held) return d.stop({threadId: c.state.threadId, runId: d.state.id});
    return c.stop();
  };
  for (const method of ['steer', 'queue']) {
    const original = api[method];
    api[method] = async data => {
      const source = rooms.get(data?.threadId);
      if (holdingInput(source)) {
        if (method === 'steer') return queueDuringHandoff(source, data);
        requireAccountStable();
        if (!closing && source.enqueueFollowUp) return source.queue(data);
        if (continuations.get(source).sending) throw dispatchError(continuations.get(source));
        return original(data);
      }
      if (source && continuations.has(source)) await cancelContinuation(source, '收到新的真人訊息，已取消先前換房要求。');
      const c = target(data);
      continuationStates.delete(c);
      return original(data);
    };
  }
  return api;
}
