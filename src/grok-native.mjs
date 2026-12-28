import path from 'node:path';
import {lstat, open, readFile} from 'node:fs/promises';
import {checkedPath} from './files.mjs';
import {canInterjectGrok} from '../shared/grok-interjection.mjs';

// Only explicit local user input can select a native action. Other leading slashes
// are prose (in particular, /always-approve and its aliases cannot bypass K).
const aliases = new Map([
  ['深度研究', 'deep-research'], ['x搜尋', 'x'], ['網路搜尋', 'web'], ['網頁搜尋', 'web']
]);
const commands = new Set(['deep-research']);

export function grokCommand({text, source, discussionTurn}, internal) {
  if (internal || discussionTurn || (source && source !== 'local') || typeof text !== 'string') return null;
  const match = /^\/([^\s/\\]+)(?:\s+([\s\S]*))?$/u.exec(text.trim());
  if (!match) return null;
  const key = match[1].toLowerCase(), name = aliases.get(key) ?? key;
  const args = match[2] ?? '';
  if (name === 'x' || name === 'web') {
    if (!args) throw Error('請在搜尋指令後輸入要查的問題。');
    const request = name === 'x'
      ? '請只用原生 X 搜尋查下列問題，提供可核對的來源連結。無法使用 X 搜尋請明說，勿改用一般網搜。'
      : '請用原生網頁搜尋，核對第一手來源，附網址和證據位置。無法使用原生網頁搜尋請明說，勿改用其他搜尋工具。';
    return {search: name, text: request + '\n' + args};
  }
  if (['always-approve', 'yolo'].includes(name)) throw Error('Grok 的核准由 K 逐項處理，不能用指令略過。');
  if (!commands.has(name)) return null;
  if (name === 'deep-research' && !args) throw Error('請在深度研究指令後輸入要查的問題。');
  return {name, args, text: '/' + name + (args ? ' ' + args : '')};
}

export async function checkGrokCommand(agent, sessionId, command) {
  const list = await agent.request('_x.ai/commands/list', {sessionId});
  const has = name => list?.commands?.some(c => c.name === name && !c._meta?.skillPath);
  const deep = command.name === 'deep-research';
  if (!has(command.name) || (deep &&
      (!has('workflow') || !list.commands.some(c => c.name === 'deep-research' && !c._meta?.skillPath && c._meta?.workflowSource === 'builtin'))))
    throw Error('本次 Grok 對話未提供原生 /' + command.name + '，指令未送出。');
}

// Grok 1.0.116 marks the opening server-side search with backend=true.
// Its final rawOutput.name refines that same call, never establishes provenance.
export function grokSearchKind(update, previous) {
  if (!update.toolCallId || update._meta?.['x.ai/tool']?.name || update.rawInput?.tool_name) return null;
  if (update.sessionUpdate === 'tool_call') {
    if (update._meta?.backend !== true || update.kind !== 'search') return null;
    return ({XSearch: 'x_search', WebSearch: 'web_search'})[update.rawInput?.variant] ?? null;
  }
  const name = update.rawOutput?.name;
  if (previous === 'x_search' && ['x_keyword_search', 'x_semantic_search', 'x_thread_fetch', 'x_user_search'].includes(name))
    return name;
  return previous ?? null;
}

export function searchReceipt(tools, expected) {
  const used = new Set(tools.filter(t => t.status === 'completed' && t.searchKind).map(t => t.searchKind));
  const labels = {x_keyword_search: 'X 關鍵字', x_semantic_search: 'X 語意', x_user_search: 'X 帳號',
    x_thread_fetch: 'X 串文', x_search: 'X 搜尋', web_search: '網頁搜尋'};
  if ([...used].some(n => n.startsWith('x_') && n !== 'x_search')) used.delete('x_search');
  const found = [...used].map(n => labels[n]);
  if (expected === 'x' && ![...used].some(n => n.startsWith('x_'))) found.push('未收到 X 搜尋完成紀錄');
  if (expected === 'web' && !used.has('web_search')) found.push('未收到網頁搜尋完成紀錄');
  return found.join('、');
}

const paused = new Set(['user_paused', 'back_off_paused', 'no_progress_paused', 'infra_paused', 'doom_loop_paused']);

// Never follow a model-provided path. Only read known, session-owned native files.
async function nativeFile(home, workspace, sessionId, ...parts) {
  if (!/^[0-9a-f-]{36}$/iu.test(sessionId)) throw Error('Grok 原生對話編號無效。');
  const cwd = encodeURIComponent(workspace).replace(/[!'()*]/gu, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase());
  const name = path.join('sessions', cwd, sessionId, ...parts);
  const file = await checkedPath(home, name, false);
  const info = await lstat(file);
  if (!info.isFile() || info.nlink !== 1) throw Error('Grok 原生紀錄不是獨立檔案。');
  return {file, info};
}

async function nativeText(...args) {
  const {file, info} = await nativeFile(...args);
  if (info.size > 1024 * 1024) return null;
  return (await readFile(file, 'utf8')).trim() || null;
}

// The live interjection echo means "received", even when the last drain was
// missed. Only Grok's persisted user chunks prove injection into this prompt.
async function insertedTexts(log, sessionId, before, promptId) {
  const {file, info} = await log();
  if (before && (info.dev !== before.dev || info.ino !== before.ino)) return [];
  if (info.size <= (before?.size ?? 0)) return null;
  const handle = await open(file, 'r');
  try {
    const current = await handle.stat();
    if (current.ino !== info.ino || current.dev !== info.dev || current.nlink !== 1) return [];
    const texts = [];
    for await (const line of handle.readLines({start: before?.size ?? 0, end: info.size - 1, autoClose: false})) {
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      const u = row?.params?.update;
      if (row?.params?.sessionId !== sessionId || !u) continue;
      if (row.method === '_x.ai/session/update' && u.sessionUpdate === 'turn_completed') {
        if (u.prompt_id === promptId) return texts;
        texts.length = 0;
      }
      if (row.method === 'session/update' && u.sessionUpdate === 'user_message_chunk' && u._meta?.interjection === true)
        texts.push(u.content?._meta?.displayText);
    }
    return null; // The prompt reply can precede the last log write.
  } finally {
    await handle.close();
  }
}

export function grokCapabilities(state, commands = []) {
  state.capabilities.research = commands.includes('workflow') && commands.includes('deep-research');
}

const workflowStatus = {active: '執行中', complete: '已完成', failed: '失敗', cancelled: '已取消',
  interrupted: '中斷', blocked: '受阻', budget_limited: '預算已用完'};
const research = name => /^deep-research(?:-\d+)?$/u.test(name);
const statusText = status => paused.has(status) ? '已暫停' : workflowStatus[status] ?? '狀態待確認';

export function grokHostText(u) {
  const text = u.content.text;
  if (!u._meta?.hostTurn) return text;
  if (/^Workflow 'deep-research' started in the background\./u.test(text))
    return 'Grok 正在背景進行深度研究，完成後會把結果放在這裡。\n\n';
  return text;
}

// A single K send owns the foreground prompt and its native follow-ups.
// Native notifications are scoped to the current process + parent session by the controller.
export function trackGrok({state, agent, sessionId, home, command, promptId, signal, activity, changed, assistant, append}) {
  const flows = new Map(), children = new Map(), tasks = new Map(), searches = new Map();
  const childSessions = new Set(), wakes = new Set(), finishedWakes = new Set();
  const expectWake = id => { if (!finishedWakes.has(id)) wakes.add(id); };
  const backgroundId = id => /^(?:workflow|task|subagent|bash|monitor)-completed-|^(?:monitor|notification)-/u.test(id);
  let runningId, queued = false, failed = null;
  const interjections = [], followUps = new Map();
  const log = () => nativeFile(home, state.workspace, sessionId, 'updates.jsonl');
  let foreground = false, promptEnded = false, before, sending, inserted, separateReply = false;
  let uncertainInterjection = false;
  const steerable = () => foreground && !uncertainInterjection && !signal.aborted && !agent.exited;
  const updateSteer = () => {
    const enabled = !!steerable();
    if (state.capabilities.steer !== enabled) {
      state.capabilities.steer = enabled;
      changed();
    }
  };
  let signalChange = Promise.withResolvers();
  const notify = () => {
    signalChange.resolve();
    signalChange = Promise.withResolvers();
  };
  const refresh = () => {
    const jobs = [];
    for (const id of followUps.keys()) if (!finishedWakes.has(id)) jobs.push({id, label: '處理接續訊息'});
    if (inserted !== undefined) {
      let next = inserted;
      for (const text of followUps.values()) {
        if (next === interjections.length) break;
        // Grok's queue_text_from_blocks trims each text block (Rust str::trim).
        const original = interjections[next].text;
        if (text !== original && text !== original.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '')) break;
        interjections[next++].grokInterjection = 'followUp';
      }
      // A late prompt can start after the RPC. Until it is accounted for keep
      // ownership and the stop button, even if the evidence is unavailable.
      if (next < interjections.length) jobs.push({label: '插話處理待確認'});
    }
    for (const [id, flow] of flows) {
      if (flow.status === 'active') jobs.push({id, label: research(flow.name) ? '深度研究' : flow.name,
        phase: flow.current_phase, activeAgents: flow.active_agents});
    }
    for (const child of children.values()) if (flows.get(child.workflow)?.status !== 'active') jobs.push({label: child.label, id: child.id});
    jobs.push(...tasks.values());
    if (wakes.size && !jobs.length) jobs.push({label: '整理背景結果'});
    state.nativeJobs = jobs;
    notify();
    changed();
  };
  const update = u => {
    switch (u.sessionUpdate) {
      case 'response_completed':
        if (interjections.length) separateReply = true;
        return;
      case 'agent_message_chunk': {
        // The next response can start with a heading immediately after a URL.
        if (!separateReply || !u.content?.text) return;
        separateReply = false;
        const reply = assistant();
        if (reply?.text && !reply.text.endsWith('\n\n')) reply.text += reply.text.endsWith('\n') ? '\n' : '\n\n';
        return;
      }
      case 'workflow_updated': {
        const id = u.run_id;
        if (!id || !u.status) return;
        const old = flows.get(id);
        if (old && (old.revision > u.revision || (old.revision === u.revision && old.status !== 'active'))) return;
        flows.set(id, u);
        if (u.status !== 'active') {
          if (u.status !== 'complete' && !paused.has(u.status)) failed = 'Grok 工作流程' + statusText(u.status) + '。';
          if (old?.status === 'active' && !u.foreground && ['complete', 'failed'].includes(u.status))
            expectWake('workflow-completed-' + id + '-' + u.revision);
        }
        break;
      }
      case 'subagent_spawned':
        if (u.subagent_id && u.parent_session_id === sessionId) {
          if (u.child_session_id) childSessions.add(u.child_session_id);
          children.set(u.subagent_id, {id: u.subagent_id, label: 'Grok 原生子代理', attempt: u.attempt_id,
            workflow: u.workflow_run_id});
        }
        break;
      case 'subagent_progress':
        activity.record();
        return;
      case 'subagent_finished': {
        const child = children.get(u.subagent_id);
        if (!child || (child.attempt && child.attempt !== u.attempt_id)) return;
        children.delete(u.subagent_id);
        if (!child.workflow && u.will_wake) expectWake('subagent-completed-' + u.subagent_id);
        break;
      }
      case 'background_tasks':
        if (!Array.isArray(u.tasks)) return;
        if (!u.truncated) tasks.clear();
        for (const row of u.tasks) {
          if (row.status === 'running') tasks.set(row.task_id, {id: row.task_id, label: '背景命令'});
          else tasks.delete(row.task_id);
        }
        break;
      case 'task_backgrounded':
        tasks.set(u.task_id, {id: u.task_id, label: '背景命令'});
        break;
      case 'task_completed': {
        const id = u.task_snapshot?.task_id ?? u.task_snapshot?.taskId ?? u.task_id;
        if (!id) return;
        tasks.delete(id);
        if (u.will_wake) expectWake('task-completed-' + id);
        break;
      }
      case 'auto_compact_started':
        state.progress.compaction = '壓縮中';
        activity.record('compacting');
        changed();
        return;
      case 'auto_compact_failed':
        failed = 'Grok 回報脈絡壓縮失敗。';
        state.progress.compaction = '壓縮失敗';
        break;
      case 'auto_compact_completed':
        state.progress.compaction = '壓縮完成';
        state.progress.contextUsage = null;
        state.progress.compactions = (state.progress.compactions ?? 0) + 1;
        break;
      case 'session_status': {
        const c = u.context_window;
        if (Number.isFinite(c?.context_tokens) && c.context_window_size > 0) {
          state.progress.contextUsage = {used: c.context_tokens, size: c.context_window_size};
          changed();
        }
        return;
      }
      case 'turn_completed': {
        const usage = u.usage?.totals ?? u.usage;
        if (Number.isFinite(usage?.totalTokens)) state.progress.tokenUsage = {last: {
          totalTokens: usage.totalTokens, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens}};
        if (u.prompt_id === runningId) runningId = null;
        if (promptId && u.prompt_id === promptId) {
          promptEnded = true;
          foreground = false;
          updateSteer();
        }
        if (typeof u.prompt_id === 'string' && u.prompt_id.startsWith('interject-fallback-')) {
          finishedWakes.add(u.prompt_id);
          if (u.stop_reason !== 'end_turn') failed ??= 'Grok 處理接續訊息時中斷，請核對已收到的內容。';
        }
        if (backgroundId(u.prompt_id)) {
          const id = u.prompt_id.replace(/^(?:bash|monitor)-completed-/u, 'task-completed-');
          wakes.delete(id);
          finishedWakes.add(id);
          if (u.stop_reason !== 'end_turn') failed ??= 'Grok 整理背景結果時中斷，請核對已收到的內容。';
        }
        break;
      }
      default: return;
    }
    activity.record();
    refresh();
  };

  const pending = () => runningId || queued || state.nativeJobs.length || children.size;
  const check = () => {
    if (signal.aborted || agent.exited) throw Object.assign(Error('原生背景工作已中斷。'), {processEnded: true});
  };
  const cancelReceipt = () => sending?.cancel();
  const reconcile = async result => {
    await sending?.done.promise;
    if (!interjections.length) return;
    check();
    let texts;
    if (!result?._meta?.promptId || result._meta.promptId === promptId) {
      // Re-read only the receipt. Neither the prompt nor the interjection is retried.
      for (const delay of [0, 40, 120, 280]) {
        if (delay) await new Promise(resolve => setTimeout(resolve, delay));
        check();
        texts = await insertedTexts(log, sessionId, before, promptId).catch(() => null);
        if (texts) break;
      }
    }
    // The prefix drained by the running turn comes first. Later messages (even
    // identical ones) have distinct fallback prompt IDs and must finish too.
    inserted = 0;
    for (const text of texts ?? []) {
      if (inserted === interjections.length || interjections[inserted].text !== text) break;
      interjections[inserted++].grokInterjection = 'inserted';
    }
    refresh();
  };
  return {
    get hasInterjections() { return interjections.length > 0 || uncertainInterjection; },
    async interject(input, message, current, accept) {
      const eligible = () => !sending && steerable() && current();
      const unavailable = () => Object.assign(Error('目前無法插話，訊息未送出。'), {notSent: true});
      if (!eligible()) throw unavailable();
      if (!canInterjectGrok(input))
        throw Object.assign(Error('這則訊息無法立即插話，未送出。'), {notSent: true, queueOnly: true});
      if (!interjections.length) {
        const start = await log().catch(error => {
          if (error.code !== 'ENOENT') throw unavailable();
        });
        if (!eligible() || interjections.length) throw unavailable();
        before = start?.info;
      }
      const echo = Promise.withResolvers(), cancelled = Promise.withResolvers(), done = Promise.withResolvers();
      const cancel = () => cancelled.reject(Error('Grok 插話接收未確認，未重送。'));
      sending = {message, echo, done, cancel};
      signal.addEventListener('abort', cancel, {once: true});
      const timer = setTimeout(cancel, 5000);
      interjections.push(message);
      try {
        const request = agent.request('_x.ai/interject', {sessionId, text: message.text, interjectionId: message.id});
        const [reply] = await Promise.race([Promise.all([request, echo.promise]), cancelled.promise]);
        if (reply?.result?.status !== 'queued' || signal.aborted || agent.exited)
          throw Error('Grok 插話接收未確認，未重送。');
        message.grokInterjection = 'accepted';
        await accept();
        return {sent: true, steered: true, messageId: message.id};
      } catch (error) {
        // Only accepted inputs have a slot to match. An unacknowledged request
        // stays in K's uncertain queue and cannot offset earlier receipts.
        interjections.pop();
        if (!sending.echoed && (error.notSent === true || error.rpc?.code === -32601)) throw unavailable();
        uncertainInterjection = true;
        updateSteer();
        throw Error('Grok 插話結果未確認，未重送。');
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        sending = null;
        done.resolve();
      }
    },
    dispose() {
      promptEnded = true;
      foreground = false;
      updateSteer();
      cancelReceipt();
      for (const message of interjections)
        if (message.grokInterjection === 'accepted') message.grokInterjection = 'unconfirmed';
    },
    // Children emit search evidence in separate sessions. Never project their
    // messages or permission requests into the parent's conversation.
    childTool(id, u) {
      if (!id || !u?.toolCallId || !['tool_call', 'tool_call_update'].includes(u.sessionUpdate) ||
          !childSessions.has(id)) return;
      const key = id + '/' + u.toolCallId;
      const searchKind = grokSearchKind(u, searches.get(key)?.searchKind);
      if (searchKind) searches.set(key, {searchKind, status: u.status ?? searches.get(key)?.status});
      else searches.delete(key);
    },
    receipt(tools) {
      return searchReceipt([...tools, ...searches.values()], command?.search);
    },
    receive(method, params) {
      if (method === '_x.ai/queue/changed') {
        queued = !!params.entries?.length;
        const id = params.runningPromptId;
        // Require the ID K supplied, not an unrelated prompt on the same session.
        foreground = !promptEnded && !!promptId && id === promptId && params.runningKind === 'prompt';
        updateSteer();
        if (typeof id === 'string' && id.startsWith('interject-fallback-') && !followUps.has(id)) {
          followUps.set(id, params.runningText);
          separateReply = true;
          refresh();
        }
        // Ordinary foreground and control requests already own an RPC. Only native
        // follow-ups need tracking past their queue removal and until turn_completed.
        if (backgroundId(params.runningPromptId)) runningId = params.runningPromptId;
        notify();
      } else if (method === '_x.ai/session/interjection') {
        if (sending && params.interjectionId === sending.message.id && params.text === sending.message.text) {
          sending.echoed = true;
          sending.echo.resolve();
        }
      } else if (['_x.ai/session_notification', '_x.ai/session/update', 'session/update'].includes(method)) {
        update(params.update ?? {});
      }
    },
    processEnded() {
      cancelReceipt();
      updateSteer();
      notify();
    },
    async finish(result) {
      promptEnded = true;
      foreground = false;
      updateSteer();
      if (runningId === result?._meta?.promptId) runningId = null;
      if (result?.stopReason === 'cancelled' || result?.stopReason === 'refusal') return null;
      signal.addEventListener('abort', notify, {once: true});
      try {
        if (interjections.length) await reconcile(result);
        while (pending()) {
          check();
          await signalChange.promise;
        }
        check();
        for (const [id, flow] of flows) {
          if (flow.status === 'active') continue;
          const title = research(flow.name) ? '深度研究' : flow.name;
          const report = research(flow.name) && flow.status === 'complete' && /^wf_[a-zA-Z0-9_-]+$/u.test(id)
            ? await nativeText(home, state.workspace, sessionId, 'workflows', id, 'scratch', 'report.md').catch(() => null)
            : null;
          check();
          const content = report || flow.result_summary;
          if (flow.pause_message?.includes('scratch atomic persist'))
            failed = 'Grok 寫入暫存報告失敗，請核對工作資料夾及路徑長度。';
          const partial = /\*\*Status:\s*Partial\*\*/iu.test(content);
          const note = report ? (partial ? '原生報告，僅部分查證' : '原生報告') : research(flow.name) && flow.status === 'complete'
            ? '未讀到完整報告，僅顯示原生回傳內容' : statusText(flow.status);
          append('**Grok ' + title + ' · ' + note + '**' + (content ? '\n\n' + content : ''));
        }
        if (command?.search && !assistant()?.text && result.stopReason === 'end_turn') append('Grok 未回傳搜尋結果。');
        if (command?.name && !assistant()?.text && result.stopReason === 'end_turn') {
          append('Grok 已結束 /' + command.name + ' 指令，沒有回傳文字。');
        }
        return failed ?? (uncertainInterjection ? 'Grok 插話結果未確認，請核對已收到的內容。未重送。' : null);
      } finally {
        signal.removeEventListener('abort', notify);
      }
    }
  };
}
