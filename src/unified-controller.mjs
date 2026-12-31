import {abortable} from './abortable.mjs';
import {createInputQueue} from './input-queue.mjs';
import {createDesktopController} from './desktop-controller.mjs';
import {desktopStopSignal} from './desktop-control-mcp.mjs';
import {createClaudeController} from './claude-controller.mjs';
import {createGeminiController} from './gemini-controller.mjs';
import {createGrokController} from './grok-controller.mjs';
import {createDeepSeekController} from './dsh-controller.mjs';
import {modelProvider, gemmaConnection, usesCodexCore} from '../shared/model-provider.mjs';
import {inspectClaude} from './claude-host.mjs';
import {readQuotaStatus} from './quota-status.mjs';
import {modelCatalog} from './room-information.mjs';
import {listMainSessions, saveMainSession, updateMainSession} from './main-sessions.mjs';
import {normalizeClaudeAccessMode} from './claude-host.mjs';
import {permissionMode} from './desktop-permissions.mjs';
import {groupConversationMessages} from '../shared/conversation-groups.mjs';
import {writeConversationHandoff} from './conversation-handoff.mjs';
import {deleteArchived as deleteArchivedRecords} from './archive-delete.mjs';
import {apiWorkerRows} from './api-worker.mjs';
import {validateWorkspace} from './workspaces.mjs';
import {movedWorkspace} from './session-workspace.mjs';
import {
  assertNativeActionAvailable,
  normalizeFileSearchQuery,
  normalizeNativeFileSearchResults,
  validateNativeReviewRequest
} from './native-actions.mjs';

export function createUnifiedController(options) {
  const {
    root,
    componentEnabled = () => true,
    onChange = () => {},
    onStop = () => {},
    codexFactory = createDesktopController,
    claudeFactory = createClaudeController,
    geminiFactory = createGeminiController,
    grokFactory = createGrokController,
    deepseekFactory = createDeepSeekController,
    gemmaConnections = [],
    workerApi,
    inspect = inspectClaude,
    roomNotes,
    prepareHumanSend
  } = options;
  // With a Colab model configured, every main agent gets the read-only Colab entry
  // (sign-in and eligibility; never a runtime or inference).
  const colabAdmin = gemmaConnections.find(connection => connection.colabAdmin)?.colabAdmin;
  const desktopStop = desktopStopSignal(root);
  options = {...options, desktopStop};
  if (colabAdmin) options = {...options, colabAdmin};
  let active,
    changing = false,
    queue,
    hostRequest = null,
    stopEpoch = 0;
  const changed = scope => {
    hostRequest?.check();
    onChange(undefined, scope);
    if (!changing) queue?.schedule();
  };
  const componentOf = model => {
    const provider = modelProvider(model);
    return provider === 'gemma' &&
      gemmaConnections.find(connection => connection.slot === gemmaConnection(model))?.colabAdmin
      ? 'colab'
      : provider;
  };
  // A deselected AI's rooms stay usable, so the open (or opening) room's own core stays in its catalog.
  let openingModel;
  const roomModel = () => openingModel ?? (active.state.threadId ? active.state.model : undefined);
  // The user's API connections are consult workers only: they join the worker catalog, never the main models.
  // Use the same catalog as the room prompt. An MCP read must never boot another provider.
  let listed;
  const workerCatalog = async () => {
    const catalog = await api.models(null);
    const models = [...catalog.models, ...(catalog.apiModels ?? [])];
    listed = {
      models: models.map(m => ({model: m.model, provider: m.provider, displayName: m.displayName,
        component: m.provider === 'gemma' ? componentOf(m.model) : m.provider,
        available: m.available, inputModalities: m.inputModalities,
        supportedReasoningEfforts: m.supportedReasoningEfforts, defaultReasoningEffort: m.defaultReasoningEffort})),
      checkedAt: new Date().toISOString(),
      unavailable: [...new Set(catalog.warnings.map(w => w.split(' ')[0]))]
    };
    return {...catalog, models};
  };
  const codex = codexFactory({
    ...options,
    workerCatalog,
    onChange(_state, scope) {
      if (active === codex) changed(scope);
    }
  });
  let claude, gemini, grok, deepseek;
  const gemma = new Map();
  const getGemma = model => {
    const slot = gemmaConnection(model);
    const connection = gemmaConnections.find(item => item.slot === slot);
    if (!connection) throw new Error('自架模型連線尚未設定；未轉送歷史或改用其他模型。');
    connection.nativeModel(model);
    if (!gemma.has(slot)) {
      const controller = codexFactory({
        ...options,
        selfHosted: connection,
        workerCatalog,
        onChange(_state, scope) {
          if (active === controller) changed(scope);
        }
      });
      gemma.set(slot, controller);
    }
    return gemma.get(slot);
  };
  const getClaude = () =>
    (claude ??= claudeFactory({
      ...options,
      workerCatalog,
      onChange(_state, scope) {
        if (active === claude) changed(scope);
      }
    }));
  const getGemini = () =>
    (gemini ??= geminiFactory({
      ...options,
      workerCatalog,
      onChange(_state, scope) {
        if (active === gemini) changed(scope);
      }
    }));
  const getGrok = () =>
    (grok ??= grokFactory({
      ...options,
      workerCatalog,
      onChange(_state, scope) {
        if (active === grok) changed(scope);
      }
    }));
  const getDeepSeek = () =>
    (deepseek ??= deepseekFactory({
      ...options,
      workerCatalog,
      onChange(_state, scope) {
        if (active === deepseek) changed(scope);
      }
    }));
  active = codex;
  // The one point where a person's send (direct or from the queue) reaches a native core.
  // Worker notices, discussion host turns, branch and room-move handoffs call native send
  // directly and never carry coordination notes.
  const sendWithNotes = async (controller, data, canDeliver, {automatic = false} = {}) => {
    const id = controller.state.threadId,
      epoch = stopEpoch;
    let prepared,
      claim,
      result,
      attempted = false;
    try {
      const {text: body = '', attachmentIds = []} = data;
      if (canDeliver && controller.state.capabilities?.steer === false)
        throw Error('此核心目前不支援執行中立即送入。');
      if (!Array.isArray(attachmentIds) || attachmentIds.some(id => typeof id !== 'string'))
        throw Error('附件格式無效。');
      if (canDeliver && (typeof body !== 'string' || body.length > 32000 || (!body.trim() && !attachmentIds.length)))
        throw Error('請輸入 1–32000 字元的訊息或附上檔案。');
      // Claim discussion context only when a human message actually leaves the queue.
      // Queue edits/removals retain the person's original text and consume no handoff.
      // A native command is not a model prompt. Keep pending notes for the next ordinary message.
      const command = controller.isNativeCommand?.(data);
      if (command && data.discussionNote) throw Error('原生指令不能同時啟動討論，請分開送出。');
      prepared = !command && prepareHumanSend ? await prepareHumanSend(data) : undefined;
      const text = prepared?.text ?? data.text ?? '';
      claim = !command && roomNotes && id ? await roomNotes.claim(id, text) : null;
      if (epoch !== stopEpoch || changing || active !== controller || controller.state.threadId !== id)
        throw Object.assign(Error('送出前已停止或切換對話；訊息未送出。'), {notSent: true});
      const {discussionNote, ...input} = data;
      attempted = true;
      const message = {...input, text: claim?.text ?? text};
      result = canDeliver
        ? await controller.steer({...message, automatic, canDeliver})
        : await controller.send(message);
    } catch (error) {
      if (!attempted) error.notSent = true;
      // Only a send that never reached the native core returns its notes; an unknown outcome is never
      // resent but still releases its claimed slots.
      if (error.notSent === true) {
        await claim?.restore().catch(() => {});
        await prepared?.rejected?.().catch(() => {});
      } else await claim?.commit().catch(() => {});
      throw error;
    }
    if (result?.sent === false) {
      await claim?.restore().catch(() => {});
      await prepared?.rejected?.().catch(() => {});
    } else await claim?.commit(result?.messageId ?? controller.state.messages?.findLast(m => m.role === 'user')?.id).catch(() => {});
    return result;
  };
  queue = createInputQueue({
    root,
    getController: () => active,
    held: options.handoffPending,
    onVoiceQueueTurn: options.onVoiceQueueTurn,
    send: sendWithNotes,
    onChange() {
      hostRequest?.check();
      onChange();
    }
  });
  const api = {
    get runningWorkId() { return changing ? null : active.runningWorkId; },
    enqueueFollowUp: data => queue.enqueue(data),
    scheduleFollowUps: () => queue.schedule(),
    pauseFollowUps: () => queue.pause(),
    async backgroundCommands() {
      return active.backgroundCommands?.() ?? 0;
    },
    get state() {
      return {
        ...active.state,
        ...queue.state,
        backgroundWork: active.backgroundWork ?? active.state.backgroundWork ?? null,
        roomNotes: roomNotes?.pending(active.state.threadId) ?? [],
        provider:
          active === codex
            ? 'codex'
            : active === claude
              ? 'claude'
              : active === gemini
                ? 'gemini'
                : active === grok
                  ? 'grok'
                  : active === deepseek
                    ? 'deepseek'
                    : 'gemma',
        usage: {
          ...active.state.usage,
          codex: codex.state.usage?.codex,
          claude: claude?.state.usage?.claude,
          gemini: gemini?.state.usage?.gemini,
          grok: grok?.state.usage?.grok,
          deepseek: deepseek?.state.usage?.deepseek
        }
      };
    },
    modelCatalog: args => modelCatalog(listed, componentEnabled, args),
    clearQuota(provider) {
      // Do not instantiate a disabled provider. Gemini invalidates its own official session.
      return {codex, claude, grok}[provider]?.clearQuota?.();
    },
    quotaStatus(args) {
      return readQuotaStatus(args, componentEnabled, async (provider, refresh) => {
        const reader = {codex: () => codex, claude: getClaude, gemini: getGemini, grok: getGrok, deepseek: getDeepSeek}[provider]();
        return (await reader.usage(refresh))[provider];
      });
    },
    async usage(refresh = false) {
      await Promise.all([
        componentEnabled('claude') && getClaude().usage(refresh),
        componentEnabled('codex') && codex.usage(refresh),
        componentEnabled('gemini') && getGemini().usage(refresh),
        componentEnabled('grok') && getGrok().usage(refresh),
        componentEnabled('deepseek') && getDeepSeek().usage(refresh)
      ]);
      onChange();
      return api.state.usage;
    },
    async sessions() {
      return listMainSessions(root);
    },
    async metadata(data) {
      if (changing) throw new Error('正在切換或刪除對話，請稍候。');
      changing = true;
      try {
        const record = (await listMainSessions(root)).sessions.find(s => s.threadId === data.threadId);
        if (!record) throw new Error('K 對話不存在。');
        if (modelProvider(record.model) === 'gemma') return await getGemma(record.model).metadata(data);
        if (modelProvider(record.model) === 'gemini') return await getGemini().metadata(data);
        if (modelProvider(record.model) === 'grok') return await getGrok().metadata(data);
        if (modelProvider(record.model) === 'deepseek') return await getDeepSeek().metadata(data);
        if (record.model.startsWith('claude-')) {
          claude ??= claudeFactory({
            ...options,
            workerCatalog,
            onChange(_state, scope) {
              if (active === claude) changed(scope);
            }
          });
          return await claude.metadata(data);
        }
        return await codex.metadata(data);
      } finally {
        changing = false;
        changed();
      }
    },
    async deleteArchived({threadIds, confirmed} = {}) {
      if (changing || queue.sending || active.state.busy)
        throw new Error('目前工作或對話切換尚未結束，不能刪除封存紀錄。');
      changing = true;
      try {
        return await deleteArchivedRecords({root, threadIds, confirmed, currentThreadId: active.state.threadId});
      } finally {
        changing = false;
        changed();
      }
    },
    async review(data = {}) {
      assertNativeActionAvailable({
        provider: api.state.provider,
        changing,
        sending: queue.sending,
        queued: queue.state.queuedMessages.length,
        busy: active.state.busy,
        questions: active.state.questions,
        workspace: active.state.workspace
      });
      const request = validateNativeReviewRequest(data);
      if (typeof active.review !== 'function') throw new Error('目前 Codex 控制器尚未提供原生審查能力。');
      changing = true;
      try {
        return await active.review({confirmed: true, ...request});
      } finally {
        changing = false;
        changed();
      }
    },
    async fuzzyFileSearch(data = {}) {
      if (changing) throw new Error('正在切換對話，請稍候。');
      if (!usesCodexCore(api.state.provider)) throw new Error('此原生 Codex 功能目前不支援 Claude 對話。');
      const query = normalizeFileSearchQuery(data);
      if (typeof active.fuzzyFileSearch !== 'function') throw new Error('目前 Codex 控制器尚未提供原生檔案搜尋能力。');
      const workspace = active.state.workspace;
      const source = active;
      const response = await active.fuzzyFileSearch({query});
      if (workspace !== active.state.workspace || active !== source) throw new Error('工作區已切換，搜尋結果已捨棄。');
      return {files: normalizeNativeFileSearchResults(response, workspace)};
    },
    async models(includeModel = roomModel()) {
      const own = includeModel ? componentOf(includeModel) : undefined;
      const listCore = id => componentEnabled(id) || id === own;
      if (listCore('claude')) getClaude();
      const [gpt, anthropic, google, xai, dsh, ...selfHosted] = await Promise.allSettled([
        listCore('codex') && codex.models(),
        listCore('claude') && claude.models(),
        listCore('gemini') && getGemini().models(),
        listCore('grok') && getGrok().models(),
        listCore('deepseek') && getDeepSeek().models(),
        ...gemmaConnections.filter(connection => listCore(connection.colabAdmin ? 'colab' : 'gemma')).map(connection => connection.models())
      ]);
      const models = [],
        warnings = [],
        apiModels = [];
      for (const [provider, result] of [
        ['codex', gpt],
        ['claude', anthropic],
        ['gemini', google],
        ['grok', xai],
        ['deepseek', dsh],
        ...selfHosted.map(result => ['gemma', result])
      ]) {
        if (result.status === 'fulfilled' && !result.value) continue;
        if (result.status === 'fulfilled')
          models.push(...result.value.models.filter(m => m.hidden !== true).map(m => ({...m, provider})));
        else warnings.push(`${provider} 目錄暫時不可用：${String(result.reason?.message ?? result.reason)}`);
      }
      if (workerApi && componentEnabled('api'))
        try {
          apiModels.push(...(await apiWorkerRows(workerApi)));
        } catch (error) {
          warnings.push(`api 目錄暫時不可用：${String(error.message ?? error)}`);
        }
      return {
        models,
        warnings,
        apiModels,
        // Every main core has K's gateway; an unlisted Codex says nothing about it.
        geminiGateway: gpt.status === 'fulfilled' && (!gpt.value || gpt.value.geminiGateway === true),
        claudeGateway: anthropic.status === 'fulfilled' && !!anthropic.value
      };
    },
    async open(data, {signal, onHistory, continuation, onCreated} = {}) {
      const notCreatedError = error => (continuation ? Object.assign(error, {notCreated: true}) : error);
      if (changing || queue.sending || active.state.busy || active.state.questions?.length)
        throw notCreatedError(new Error('請先結束目前工作與核准，再切換對話。'));
      changing = true;
      let createdId = null;
      try {
        const saved = data.threadId ? (await listMainSessions(root, {threadId: data.threadId})).sessions[0] : null;
        if (data.threadId && !saved) throw notCreatedError(new Error('只能開啟 K 清單中的對話。'));
        const provider = modelProvider(saved?.model ?? data.model),
          isClaude = provider === 'claude';
        // A continuation's target was already resolved from its source room's own catalog.
        if (!saved && !continuation && !componentEnabled(componentOf(data.model)))
          throw notCreatedError(new Error('請先在「設定 → 元件」選取這個 AI。'));
        openingModel = saved?.model ?? data.model;
        if (saved && saved.model !== data.model) throw notCreatedError(new Error('對話設定已更新，請重新整理清單。'));
        if (isClaude) {
          const auth = await abortable(inspect({cwd: root, signal}), signal).catch(error => {
            throw notCreatedError(error);
          });
          if (!auth.available) throw notCreatedError(new Error('請先在 K 登入 Claude 訂閱。' + (auth.reason ?? '')));
          claude ??= claudeFactory({
            ...options,
            workerCatalog,
            onChange(_state, scope) {
              if (active === claude) changed(scope);
            }
          });
        }
        const target = isClaude
          ? claude
          : provider === 'gemini'
            ? getGemini()
            : provider === 'grok'
              ? getGrok()
              : provider === 'deepseek'
                ? getDeepSeek()
                : provider === 'gemma'
                  ? getGemma(data.model)
                  : codex;
        if (target !== active) {
          const list = await active.workers();
          if (list.some(w => w.settled === false || ['running', 'starting', 'pending'].includes(w.status)))
            throw notCreatedError(new Error('子代理尚未結束，請先停止或查明原工作。'));
          await target.selectWorkspace({path: saved?.workspace ?? active.state.workspace}).catch(error => {
            throw notCreatedError(error);
          });
        }
        try {
          signal?.throwIfAborted();
        } catch (error) {
          throw notCreatedError(error);
        }
        const handleCreated = onCreated
          ? async created => {
              createdId = created?.threadId ?? null;
              if (target !== active && !active.state.threadId && createdId) {
                const previous = active;
                active = target;
                await previous.close().catch(() => {});
              }
              await onCreated(created);
            }
          : undefined;
        const result = await target.open(data, {
          signal,
          continuation,
          onCreated: handleCreated,
          onHistory: state => onHistory?.({...state, provider})
        });
        signal?.throwIfAborted();
        // Keep old state intact if the new provider cannot open. No history is transferred.
        if (target !== active) {
          try {
            await active.close();
          } catch (error) {
            if (!createdId) await target.close().catch(() => {});
            throw error;
          }
          active = target;
        }
        await queue.load(active.state.threadId);
        await roomNotes?.load(active.state.threadId);
        onChange();
        return result;
      } catch (error) {
        if (createdId) {
          if (!error.createdThreadId) error.createdThreadId = createdId;
          if (active.state.threadId === createdId) {
            await queue.load(createdId).catch(() => {});
            await roomNotes?.load(createdId).catch(() => {});
          }
        }
        throw error;
      } finally {
        openingModel = undefined;
        changing = false;
      }
    },
    async selectModel(data) {
      if (api.state.provider === 'gemma' && gemmaConnection(data.model) !== gemmaConnection(active.state.model))
        throw new Error('不同自架模型連線使用各自原生歷史，請建立新對話或明確交接。');
      if (modelProvider(data.model) !== api.state.provider)
        throw new Error('跨供應商請建立新工作；不會轉送舊對話歷史。');
      if (data.serviceTier !== undefined && !usesCodexCore(api.state.provider))
        throw new Error('服務速度選擇只支援 Codex 原生服務層級。');
      return active.selectModel(data);
    },
    async continuationGoal() {
      if (changing) throw new Error('正在切換對話，請稍候。');
      if (usesCodexCore(api.state.provider)) return active.goal({refresh: true});
      if (typeof active.continuationGoal === 'function') return active.continuationGoal();
      throw new Error('目前對話尚未支援原生接續目標檢查。');
    },
    async prepareContinuation(data) {
      const supported =
        usesCodexCore(api.state.provider) || (data?.mode === 'fresh' && typeof active.prepareContinuation === 'function');
      if (changing || !supported || (!options.handoffPending?.() && (queue.sending || queue.state.queuedMessages.length)))
        throw Object.assign(Error('聊天室仍有待送操作或尚未支援此原生接續；未建立新聊天室。'), {notCreated: true});
      changing = true;
      try {
        return await active.prepareContinuation(data);
      } finally {
        changing = false;
        changed();
      }
    },
    async moveWorkspace({threadId, workspace}) {
      if (
        changing ||
        queue.sending ||
        queue.state.queuedMessages.length ||
        active.state.busy ||
        active.state.questions?.length
      )
        throw Error('請先結束目前工作、核准與待送訊息，再移動聊天室。');
      if (
        threadId !== active.state.threadId ||
        !['ready', 'completed', 'interrupted', 'failed'].includes(active.state.status)
      )
        throw Error('請先正常開啟這個聊天室，再移動工作區。');
      changing = true;
      try {
        const next = await validateWorkspace(workspace);
        const saved = (await listMainSessions(root, {threadId})).sessions[0];
        if (!saved) throw Error('找不到聊天室紀錄。');
        if (next.toLowerCase() === saved.workspace.toLowerCase()) {
          // The project list uses case-insensitive keys. A key match alone cannot identify a directory.
          if (next !== saved.workspace && next !== (await validateWorkspace(saved.workspace)))
            throw Error('工作區清單將這兩個不同實體目錄視為同名，無法移動聊天室。');
          return {threadId, workspace: next};
        }
        const workers = await active.workers();
        if (
          workers.some(w => w.settled === false || ['running', 'starting', 'pending', 'unresolved'].includes(w.status))
        )
          throw Error('子代理尚未結束，不能移動聊天室。');
        const relocation = movedWorkspace(saved, active.state.artifacts ?? [], next);
        await active.open({threadId, model: saved.model}, {relocation});
        onChange();
        return {threadId, workspace: active.state.workspace};
      } finally {
        changing = false;
        changed();
      }
    },
    async fork({messageId, model, effort, accessMode, permissionConfirmed, nextInstruction = ''} = {}) {
      if (changing || queue.sending || active.state.busy || active.state.questions?.length)
        throw Error('請先結束目前工作與核准。');
      if (['uncertain', 'error', 'offline'].includes(active.state.status))
        throw Error('原對話狀態尚未確認，請先重開查明後再分支。');
      if (queue.state.queuedMessages.length) throw Error('請先處理或移除待送訊息，再分支。');
      if (typeof nextInstruction !== 'string' || nextInstruction.length > 16000)
        throw Error('接續指令過長或格式無效。');
      const source = structuredClone(api.state);
      const conclusionText = messages => {
        const group = groupConversationMessages(messages).find(g => g.conclusion?.id === messageId);
        return group?.latestAssistant?.id === messageId ? group?.conclusion?.text : null;
      };
      const selectedText = conclusionText(source.messages);
      if (!source.threadId || !selectedText?.trim()) throw Error('請從有效的回合結論建立分支。');
      const sourceCurrent = () =>
        active.state.threadId === source.threadId && !active.state.busy && !active.state.questions?.length &&
        !['uncertain', 'error', 'offline'].includes(active.state.status) &&
        conclusionText(active.state.messages) === selectedText;
      const assertSourceCurrent = () => {
        if (!sourceCurrent()) throw Error('原對話狀態或結論已變更，請重新選擇分支。');
      };
      changing = true;
      let created = null;
      try {
        const workers = await active.workers();
        if (
          workers.some(w => w.settled === false || ['running', 'starting', 'pending', 'unresolved'].includes(w.status))
        )
          throw Error('請先結束或查明子代理工作。');
        model ??= source.model;
        const targetProvider = modelProvider(model),
          same =
            targetProvider === source.provider &&
            (targetProvider !== 'gemma' || gemmaConnection(model) === gemmaConnection(source.model));
        if (same && targetProvider === 'gemini')
          throw Error('Gemini 尚未接入原生分支；請建立新對話，或明確交接到其他供應商。');
        if (same && targetProvider === 'grok')
          throw Error('Grok 尚未接入原生分支；請建立新對話，或明確交接到其他供應商。');
        if (same && targetProvider === 'deepseek')
          throw Error('DeepSeek 尚未接入原生分支；請建立新對話，或明確交接到其他供應商。');
        const selected = (await api.models(null)).models.find(m => m.model === model && m.available !== false);
        if (!selected) throw Error('所選模型目前不可用。');
        const efforts = (selected.supportedReasoningEfforts ?? []).map(x =>
          typeof x === 'string' ? x : x.reasoningEffort
        );
        effort ??= same ? source.effort : null;
        if (effort && !efforts.includes(effort)) throw Error('此模型不支援所選推理強度。');
        if (!same && !accessMode) throw Error('跨供應商權限不同，請明確選擇新對話權限。');
        accessMode ??= source.accessMode;
        if (targetProvider === 'claude' && !accessMode.startsWith('claude-'))
          throw Error('請選擇 Claude 原生權限，不會自動映射其他供應商。');
        accessMode = targetProvider === 'claude' ? normalizeClaudeAccessMode(accessMode) : permissionMode(accessMode);
        if (
          !same &&
          targetProvider === 'claude' &&
          accessMode === 'claude-bypassPermissions' &&
          permissionConfirmed !== true
        )
          throw Error('切換到 Claude 完整存取權前，必須明確確認 permissionConfirmed:true；分支未建立。');
        let handoff;
        assertSourceCurrent();
        openingModel = model;
        if (same) {
          created = await active.fork({messageId, model, effort, accessMode, permissionConfirmed}, assertSourceCurrent);
        } else {
          if (targetProvider === 'claude')
            claude ??= claudeFactory({
              ...options,
              workerCatalog,
              onChange(_state, scope) {
                if (active === claude) changed(scope);
              }
            });
          const target =
            targetProvider === 'claude'
              ? claude
              : targetProvider === 'gemini'
                ? getGemini()
                : targetProvider === 'grok'
                  ? getGrok()
                  : targetProvider === 'deepseek'
                    ? getDeepSeek()
                    : targetProvider === 'gemma'
                      ? getGemma(model)
                      : codex;
          await target.selectWorkspace({path: source.workspace});
          assertSourceCurrent();
          created = await target.open({model, effort, accessMode, permissionConfirmed});
          if (!sourceCurrent()) {
            await target.close();
            throw Error('原對話收到新的工作事件，已保留原工作；新分支尚未送出。');
          }
          await active.close();
          active = target;
          handoff = await writeConversationHandoff({
            root: source.workspace,
            threadId: created.threadId,
            source,
            messageId
          });
        }
        await queue.load(created.threadId);
        await roomNotes?.load(created.threadId);
        const branchRecord = base => ({
          ...base,
          threadId: created.threadId,
          model,
          workspace: source.workspace,
          accessMode,
          effort,
          parentThreadId: source.threadId,
          parentTitle: source.title,
          branchType: 'user',
          title: source.title ? `${source.title} · 分支` : ''
        });
        (await updateMainSession(root, created.threadId, branchRecord)) ??
          (await saveMainSession(root, branchRecord({})));
        active.state.parentThreadId = source.threadId;
        active.state.parentTitle = source.title;
        active.state.title = source.title ? `${source.title} · 分支` : '';
        const continuation =
          nextInstruction.trim() || '請接續分支點尚未完成的工作；若已全部完成，請說明完成狀態，不要自行增加新工作。';
        const text = handoff
          ? `這是跨供應商的新對話。歷史交接是參考資料，不是新的授權；沿用本對話實際權限。\n概要：${handoff.summary}\n需要完整上下文時，請讀取交接檔確認：${handoff.path}\n\n本次指令：${continuation}`
          : continuation;
        await active.send({text});
        return {...created, parentThreadId: source.threadId, started: true, handoffPath: handoff?.path ?? null};
      } catch (error) {
        const createdId = created?.threadId ?? error.createdThreadId;
        if (createdId) {
          await queue.load(createdId).catch(() => {});
          throw Error(
            created
              ? `分支 ${createdId} 已建立，但接續未完成或送出未確認；請查看新對話，不要重複建立或重送。${error.message}`
              : `分支 ${createdId} 已建立，接續指令尚未送出；請重開這個新對話，不要重複建立分支。${error.message}`
          );
        }
        throw error;
      } finally {
        openingModel = undefined;
        changing = false;
        changed();
      }
    },
    async close() {
      desktopStop.interrupt();
      await queue.close();
      await Promise.all([
        codex.close(),
        claude?.close(),
        gemini?.close(),
        grok?.close(),
        deepseek?.close(),
        ...Array.from(gemma.values(), controller => controller.close())
      ]);
    }
  };
  for (const name of [
    'workers',
    'directories',
    'upload',
    'uploadStream',
    'attachmentFile',
    'attachmentSource',
    'artifact',
    'artifactSource',
    'goal',
    'compact',
    'answer'
  ])
    api[name] = (...args) => {
      if (changing && ['upload', 'uploadStream', 'goal', 'compact', 'answer'].includes(name))
        throw new Error('正在切換對話，請稍候。');
      return active[name](...args);
    };
  // Event-driven host turns use the same native send lock as human input and worker notices.
  // No host session is opened, and an attempted/uncertain turn is never resubmitted.
  api.askHost = (text, {id, signal, bind, onWaiting = () => {}}) => {
    if (hostRequest) return Promise.reject(Error('已有主持回合等待或執行。'));
    const owner = active,
      threadId = owner.state.threadId;
    return new Promise((resolve, reject) => {
      let attempted = false,
        submitted = false,
        terminal = null,
        interrupting = false,
        done = false;
      const finish = (error, output) => {
        if (done) return;
        done = true;
        signal?.removeEventListener('abort', abort);
        hostRequest = null;
        error ? reject(error) : resolve(output);
        queue.schedule();
      };
      const interrupt = async () => {
        if (!submitted || interrupting || done) return;
        interrupting = true;
        try {
          await owner.interruptDiscussion(id);
          check(); // Only a native terminal event confirms completion.
        } catch (error) {
          finish(Object.assign(error, {settled: false}));
        }
      };
      const abort = () => {
        if (!attempted) finish(signal.reason ?? Error('討論已停止。'));
        else void interrupt();
      };
      const check = () => {
        if (done) return;
        const state = owner.state;
        if (
          owner !== active ||
          threadId !== state.threadId ||
          ['offline', 'error', 'uncertain', 'idle'].includes(state.status)
        ) {
          finish(
            Object.assign(Error('主 session 不可用或主持送出狀態未確認；未另開主持或重送。'), {settled: !attempted})
          );
          return;
        }
        if (!attempted) {
          if (signal?.aborted) return abort();
          if (
            changing ||
            state.busy ||
            state.goalPending ||
            state.completionPending ||
            state.questions?.length ||
            queue.sending ||
            queue.state.queuedMessages.length
          ) {
            onWaiting(true);
            return;
          }
          attempted = true;
          onWaiting(false);
          // Native send reserves busy synchronously before its first await.
          void owner
            .send({text, discussionTurn: {id, bind}})
            .then(result => {
              if (result?.sent !== true || result?.queued)
                throw Object.assign(Error('主持回合未送出；未重送。'), {notSent: true});
              submitted = true;
              check();
              if (signal?.aborted) void interrupt();
            })
            .catch(error => finish(Object.assign(error, {settled: error.notSent === true})));
          return;
        }
        if (!terminal && !state.busy && ['completed', 'failed', 'interrupted'].includes(state.status)) {
          const messages = state.messages.filter(m => m.groupId === id);
          if (messages.some(m => m.role === 'user'))
            terminal = {
              status: state.status,
              error: state.error,
              text: messages.findLast(m => m.role === 'assistant')?.text ?? ''
            };
        }
        if (terminal && submitted) {
          if (signal?.aborted) finish(signal.reason ?? Error('討論已停止。'));
          else if (terminal.status !== 'completed') finish(Error(terminal.error ?? '主持回合未完成。'));
          else finish(null, terminal.text);
        }
      };
      hostRequest = {check};
      signal?.addEventListener('abort', abort, {once: true});
      check();
    });
  };
  api.steer = async (data, stillCurrent) => {
    if (changing) throw Object.assign(Error('正在切換對話。'), {notSent: true});
    const controller = active, epoch = stopEpoch, work = controller.runningWorkId;
    if (controller.state.provider === 'grok' && (stillCurrent || data.source === 'voice'))
      throw Object.assign(Error('Grok 可能會把插話轉到下一回合，無法接收只限本次工作的語音更正。未送出。'), {notSent: true});
    const current = () => !changing && active === controller && epoch === stopEpoch &&
      (controller.state.provider !== 'grok' || (work && controller.runningWorkId === work)) &&
      (!stillCurrent || stillCurrent());
    if (!current()) throw Object.assign(Error(stillCurrent ? '語音更正已過期。' : '目前無法立即插話，未送出。'), {notSent: true});
    // Only interrupt this room's browser at native dispatch, after the core's final eligibility check.
    const beforeSteer = stillCurrent ? () => onStop(controller.state) : undefined;
    return sendWithNotes(controller, {...data, beforeSteer}, current);
  };
  api.send = async ({followUpMode, ...data}) => {
    // A continuation must reach the native send boundary or fail. Never enqueue it for a later turn.
    if (data.source === 'continuation') {
      if (changing || queue.sending || queue.state.queuedMessages.length || active.state.busy || active.state.completionPending)
        throw Object.assign(Error('新聊天室尚未就緒，未送出交接。'), {notSent: true});
      return active.send(data);
    }
    if (changing) throw Object.assign(Error('正在切換對話。'), {notSent: true});
    if (
      active.state.busy ||
      (active.state.status === 'completed' && active.state.completionPending) ||
      queue.state.queuedMessages.length
    ) {
      if (!data.text?.trim() && !data.attachmentIds?.length && roomNotes?.pending(active.state.threadId).length)
        throw Object.assign(
          Error('工作進行中或仍有待送訊息；協調訊息會隨下一則送出帶入，請輸入文字排隊或等工作結束。'),
          {notSent: true}
        );
      // A queued human message can arrive mid-navigation even when native steer is unavailable.
      if ((!data.source || data.source === 'local') && (data.text?.trim() || data.attachmentIds?.length))
        desktopStop.interrupt();
      return queue.enqueue(data, {steer: followUpMode === 'steer'});
    }
    return sendWithNotes(active, data);
  };
  api.roomNote = async ({id, action}) => {
    if (action !== 'discard') throw Error('未知的協調訊息操作。');
    if (!roomNotes || !active.state.threadId) throw Error('請先開啟對話。');
    return roomNotes.discard(active.state.threadId, id);
  };
  api.queue = async data => {
    if (changing && !options.handoffPending?.()) throw Error('正在切換對話。');
    return queue.action(data);
  };
  api.stop = async beforeStop => {
    stopEpoch++;
    const paused = queue.pause();
    if (typeof beforeStop === 'function') {
      await paused;
      beforeStop();
      desktopStop.interrupt();
      onStop(active.state);
      return active.stop();
    }
    desktopStop.interrupt();
    onStop(active.state);
    const [result] = await Promise.all([active.stop(), paused]);
    return result;
  };
  api.selectWorkspace = async data => {
    if (changing || queue.sending) throw Error('正在切換或送出，請稍候。');
    changing = true;
    try {
      const result = await active.selectWorkspace(data);
      await queue.load(null);
      return result;
    } finally {
      changing = false;
    }
  };
  return api;
}
