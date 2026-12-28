// Presentation telemetry only. Neither a clock tick nor a status/usage read is
// evidence of native work. Saved child observations remain historical only;
// never restore their phase as evidence of a live worker after restart.
export function createWorkActivity(state, now = Date.now) {
  const tools = new Map(),
    toolStates = new Map(),
    doneSteps = new Set(),
    gemini = createGeminiToolTracker();
  const begin = () => {
    tools.clear();
    toolStates.clear();
    doneSteps.clear();
    gemini.clear();
    const at = now();
    state.activity = {startedAt: at, lastEventAt: null, phase: 'starting', phaseSince: at};
  };
  const record = (phase = 'active') => {
    if (!state.activity) begin();
    const at = now(),
      previous = state.activity;
    state.activity = {
      ...previous,
      lastEventAt: at,
      phase,
      phaseSince: phase === previous.phase ? previous.phaseSince : at
    };
  };
  const stepDone = (id, phase = 'active') => {
    if (!state.activity) begin();
    if (id != null) {
      if (doneSteps.has(id)) return;
      doneSteps.add(id);
    }
    record(phase);
  };
  const markStepDone = id => {
    if (id != null) doneSteps.add(id);
  };
  // The oldest tool still running, name and start paired from the same entry.
  // Model text does not clear it; only the tool finishing does.
  const pendingEvidence = () => {
    const oldest = [...tools.values()].filter(t => typeof t.name === 'string').sort((a, b) => a.since - b.since)[0];
    if (oldest) state.activity.pendingTool = {name: oldest.name, since: oldest.since};
    else delete state.activity.pendingTool;
  };
  const tool = (id, done, kind = 'tool', name) => {
    if (!state.activity) begin();
    if (toolStates.get(id) === done) {
      // Repeated tool status is not new output, but a late name still identifies
      // the waiting tool. Keep lastEventAt and since unchanged.
      const entry = !done && tools.get(id);
      if (entry && entry.name === undefined && typeof name === 'string') {
        entry.name = name;
        state.activity = {...state.activity};
        pendingEvidence();
      }
      return;
    }
    toolStates.set(id, done);
    if (done) tools.delete(id);
    else if (!tools.has(id)) tools.set(id, {kind, since: now(), name});
    const pending = [...tools.values()];
    const phase = pending.some(t => t.kind === 'worker') ? 'worker' : pending.length ? 'tool' : 'active';
    record(phase);
    if (typeof name === 'string') state.activity.lastToolName = name;
    pendingEvidence();
    if (pending.length)
      state.activity.phaseSince = Math.min(...pending.filter(t => t.kind === phase).map(t => t.since));
  };
  return {
    begin,
    record,
    stepDone,
    markStepDone,
    tool,
    gemini,
    hasUnnamedTool: () => [...tools.values()].some(t => typeof t.name !== 'string'),
    resetSteps() {
      doneSteps.clear();
      gemini.nextTurn();
    },
    clear() {
      tools.clear();
      toolStates.clear();
      doneSteps.clear();
      gemini.clear();
      state.activity = null;
    }
  };
}

// Call only after checking the owning native thread and current turn. Child
// work, replayed history, account updates and transport pings must not refresh it.
export function codexWorkActivity(activity, {method, params: p = {}}, {selfHosted = false} = {}) {
  if (method === 'turn/started') {
    activity.begin();
    // A self-hosted turn has no model evidence until its first output: K may
    // still be preparing the local model. Keep it in the existing starting phase.
    activity.record(selfHosted ? 'starting' : 'active');
    return;
  }
  if (
    ['item/agentMessage/delta', 'item/reasoning/summaryTextDelta', 'item/reasoning/textDelta'].includes(method) &&
    p.delta
  ) {
    activity.record();
    return;
  }
  if (method === 'item/commandExecution/outputDelta' && p.delta) {
    activity.record('tool');
    return;
  }
  if (!['item/started', 'item/completed'].includes(method)) return;
  const i = p.item ?? {},
    done = method === 'item/completed';
  if (['agentMessage', 'reasoning'].includes(i.type)) activity.record();
  else if (i.type === 'contextCompaction') activity.record(done ? 'active' : 'compacting');
  else if (['mcpToolCall', 'commandExecution', 'fileChange', 'collabAgentToolCall'].includes(i.type))
    activity.tool(
      i.id,
      done,
      (i.type === 'collabAgentToolCall' && i.tool === 'wait') || /^(?:gemini|luna)_wait$/.test(i.tool ?? '')
        ? 'worker'
        : 'tool',
      i.tool ?? i.type
    );
}

export function claudeWorkActivity(activity, message) {
  if (message.isReplay || message.parent_tool_use_id) return;
  if (message.type === 'stream_event') {
    const e = message.event;
    if (e?.type === 'message_start' || ['content_block_start', 'content_block_delta'].includes(e?.type))
      activity.record();
  } else if (message.type === 'assistant') {
    activity.record();
    for (const block of message.message?.content ?? [])
      if (block.type === 'tool_use')
        activity.tool(
          block.id,
          false,
          /^(?:Agent|Task|.*__(?:luna|gemini)_wait)$/.test(block.name ?? '') ? 'worker' : 'tool',
          block.name
        );
  } else if (message.type === 'user') {
    const blocks = message.message?.content;
    for (const block of Array.isArray(blocks) ? blocks : [])
      if (block.type === 'tool_result') activity.tool(block.tool_use_id, true);
  } else if (message.type === 'system' && message.subtype === 'status' && message.status === 'compacting')
    activity.record('compacting');
  else if (message.type === 'system' && message.subtype === 'compact_boundary') activity.record();
  // tool_progress is an elapsed-time pulse, not proof of tool output.
}

const GEMINI_TERMINAL_TOOL_STATES = new Set(['DONE', 'ERROR', 'FAILED', 'CANCELED', 'CANCELLED']);
const geminiErrorText = value =>
  typeof value === 'string' ? value : typeof value?.message === 'string' ? value.message : '';
const geminiErrorTarget = value =>
  geminiErrorText(value)
    .match(/(?:write_file|read_file|read_url|command|mcp)\(([^\n]+)\)/u)?.[1]
    ?.slice(0, 1000) ?? '';

export const geminiStepId = value =>
  typeof value === 'number' && Number.isFinite(value)
    ? String(value)
    : typeof value === 'string' && value.trim()
      ? value.trim()
      : null;

export function geminiToolTarget(info) {
  if (!info || typeof info !== 'object' || Array.isArray(info)) return '';
  const p =
    info.parameters && typeof info.parameters === 'object' && !Array.isArray(info.parameters) ? info.parameters : {};
  if (typeof p.ServerName === 'string' && p.ServerName && typeof p.ToolName === 'string' && p.ToolName)
    return `${p.ServerName}/${p.ToolName}`.slice(0, 1000);
  const value =
    p.TargetFile ??
    p.AbsolutePath ??
    p.FilePath ??
    p.Url ??
    p.CommandLine ??
    p.command ??
    p.target ??
    p.ToolName ??
    p.tool;
  if (typeof value === 'string') return value.slice(0, 1000);
  return geminiErrorTarget(info.error);
}

// Shared per-turn tool ownership tracker for Gemini print (`agy -p`) activity and diagnostics.
// Keeps step_index reuse, target disambiguation, post-DONE metadata suppression, duplicate
// terminal/error deduplication, and late cross-turn attribution identical across both consumers
// without affecting other cores.
export function createGeminiToolTracker() {
  let turn = 1,
    seq = 0;
  const open = [],
    endedCurrentTurn = new Map(),
    closedErrors = new Map();

  const compatible = (entry, name, target) =>
    (!name || !entry.name || entry.name === name) && (!target || !entry.target || entry.target === target);

  const errorMessage = (step, info, isTool) =>
    (geminiErrorText(info?.error ?? step.error) ||
      (isTool && (step.state === 'ERROR' || step.state === 'FAILED') ? step.state : '')).slice(0, 1000);

  const isClosedErrorDuplicate = (stepId, errMsg, name, target) => {
    if (!errMsg) return false;
    const list = closedErrors.get(`${stepId ?? ''}\0${errMsg}`);
    if (!list) return false;
    return stepId !== null
      ? list.some(c => compatible(c, name, target))
      : list.some(c => c.name === name && c.target === target);
  };

  const rememberClosedError = (stepId, errMsg, name, target) => {
    if (!errMsg) return;
    const key = `${stepId ?? ''}\0${errMsg}`;
    let list = closedErrors.get(key);
    if (!list) {
      if (closedErrors.size >= 256) closedErrors.delete(closedErrors.keys().next().value);
      list = [];
      closedErrors.set(key, list);
    }
    if (!list.some(c => c.name === name && c.target === target) && list.length < 16) list.push({name, target});
  };

  const canMatchSuperseded = (entry, stepId, name, target) => {
    if (entry.target && target === entry.target) return true;
    if (entry.name && name === entry.name) {
      if (!entry.target) return true;
      // When the superseded entry has a known target and the incoming event only carries a name,
      // match only if no other tracked or ended entry on this step shares that tool name.
      const sameNameOpen = open.filter(e => e.stepId === stepId && e.name === entry.name).length;
      const ended = endedCurrentTurn.get(stepId);
      const sameNameEnded = ended && ended.name === entry.name ? 1 : 0;
      return sameNameOpen + sameNameEnded === 1;
    }
    return false;
  };

  const findMatch = (stepId, name, target) => {
    if (stepId === null) return null;
    const candidates = open.filter(
      e => e.stepId === stepId && compatible(e, name, target) && (e.active || canMatchSuperseded(e, stepId, name, target))
    );
    if (!candidates.length) return null;
    candidates.sort((a, b) => {
      const aTarget = target && a.target === target ? 1 : 0;
      const bTarget = target && b.target === target ? 1 : 0;
      if (aTarget !== bTarget) return bTarget - aTarget;
      const aName = name && a.name === name ? 1 : 0;
      const bName = name && b.name === name ? 1 : 0;
      if (aName !== bName) return bName - aName;
      if (a.active !== b.active) return a.active ? -1 : 1;
      return b.turn - a.turn;
    });
    return candidates[0];
  };

  const parseStep = step => {
    const stepId = geminiStepId(step.step_index);
    const info =
      step.tool_info && typeof step.tool_info === 'object' && !Array.isArray(step.tool_info) ? step.tool_info : null;
    const ownTarget = geminiToolTarget(info);
    const explicitName =
      (typeof info?.name === 'string' && info.name.trim()) ||
      (typeof step.tool_name === 'string' && step.tool_name.trim()) ||
      '';
    const hasOwnToolInfo = Boolean(explicitName || ownTarget || info?.error);
    const explicitTool = Boolean(hasOwnToolInfo || (explicitName && step.state));
    const toolStepType = !step.step_type || step.step_type === 'tool';
    const matchTarget = ownTarget || (toolStepType ? geminiErrorTarget(step.error) : '');
    const matched = toolStepType ? findMatch(stepId, explicitName, matchTarget) : null;
    const ended = !matched && stepId !== null && toolStepType ? endedCurrentTurn.get(stepId) ?? null : null;
    const isTool = Boolean(explicitTool || info || step.step_type === 'tool' || explicitName || matched);
    const done = GEMINI_TERMINAL_TOOL_STATES.has(step.state) || !!info?.error || !!step.error;
    const errMsg = errorMessage(step, info, isTool);
    return {
      stepId,
      info,
      ownTarget,
      matchTarget,
      explicitName,
      explicitTool,
      toolStepType,
      matched,
      ended,
      isTool,
      done,
      errMsg
    };
  };

  return {
    get turn() {
      return turn;
    },
    nextTurn() {
      turn++;
      endedCurrentTurn.clear();
    },
    clear() {
      turn = 1;
      open.length = 0;
      endedCurrentTurn.clear();
      closedErrors.clear();
    },
    // Used only by standalone geminiStream() (without acceptResult) to keep trailing terminal,
    // duplicate, or post-DONE metadata events bound to the just-finished turn before advancing.
    isTrailing(step) {
      if (!step || typeof step !== 'object' || Array.isArray(step) || step.step_type === 'user_input') return false;
      const {stepId, matchTarget, explicitName, toolStepType, matched, ended, done, errMsg} = parseStep(step);
      if (matched && done) return true;
      if (!matched && toolStepType && isClosedErrorDuplicate(stepId, errMsg, explicitName, matchTarget)) return true;
      if (ended && !step.state && compatible(ended, explicitName, matchTarget)) return true;
      return false;
    },
    observe(step, {settleOnly = false} = {}) {
      if (!step || typeof step !== 'object' || Array.isArray(step) || step.step_type === 'user_input') return null;
      const {stepId, ownTarget, matchTarget, explicitName, explicitTool, toolStepType, matched, ended, isTool, done, errMsg} =
        parseStep(step);

      // Ignore duplicate replays of already-closed step errors (including minimal step_index + error
      // follow-ups without tool_info) before mutating activity, ended steps, lastTools, or denials.
      if (!matched && toolStepType && isClosedErrorDuplicate(stepId, errMsg, explicitName, matchTarget))
        return {isTool: true, ignored: true, stepId};

      if (!isTool) {
        if (ended && errMsg) {
          rememberClosedError(stepId, errMsg, ended.name, ended.target);
          return {
            isTool: true,
            ignored: false,
            alreadyEnded: true,
            stepId,
            done: true,
            matched: false,
            ownerTurn: turn,
            name: ended.name || undefined,
            tool: ended.name || 'unknown',
            explicitName: '',
            ownTarget: '',
            toolTarget: ended.target,
            explicitTool: false,
            activityId: null,
            clearActivityIds: [],
            unmatchedConflict: false
          };
        }
        return {isTool: false, stepId};
      }

      if (settleOnly && (!matched || !done)) return {isTool: true, ignored: true, stepId};
      if (!done && matched && !matched.active) return {isTool: true, ignored: true, stepId};
      const endedCompatible = Boolean(ended && compatible(ended, explicitName, matchTarget));
      if (!done && ended) {
        // Ignore post-DONE metadata patches (no state) or stale/compatible ACTIVE pulses for an ended step.
        // Only a genuinely new active tool with an incompatible name/target may reopen stepId.
        if (!step.state || endedCompatible) return {isTool: true, ignored: true, stepId};
        endedCurrentTurn.delete(stepId);
      }

      const clearActivityIds = [];
      let activityId = null,
        ownerTurn = turn,
        toolName = explicitName || matched?.name || '',
        toolTarget = matchTarget || matched?.target || '',
        unmatchedConflict = false,
        alreadyEnded = false;

      if (matched) {
        ownerTurn = matched.turn;
        if (!matched.name && explicitName) matched.name = explicitName;
        if (!matched.target && matchTarget) matched.target = matchTarget;
        toolName = matched.name;
        toolTarget = matched.target;
        if (done) {
          open.splice(open.indexOf(matched), 1);
          if (matched.active) activityId = matched.id;
          if (ownerTurn === turn && stepId !== null)
            endedCurrentTurn.set(stepId, {name: toolName, target: toolTarget});
          if (errMsg) rememberClosedError(stepId, errMsg, toolName, toolTarget);
        } else {
          activityId = matched.id;
        }
      } else if (stepId !== null) {
        const currentActive = open.find(e => e.stepId === stepId && e.active);
        if (done) {
          if (endedCompatible) {
            alreadyEnded = true;
            toolName = explicitName || ended.name;
            toolTarget = ownTarget || ended.target;
            if (errMsg) rememberClosedError(stepId, errMsg, toolName, toolTarget);
          } else if (!currentActive) {
            activityId = `g${++seq}`;
            endedCurrentTurn.set(stepId, {name: toolName, target: toolTarget});
            if (errMsg) rememberClosedError(stepId, errMsg, toolName, toolTarget);
          } else if (currentActive.turn === turn) {
            unmatchedConflict = true;
            if (errMsg) rememberClosedError(stepId, errMsg, toolName, toolTarget);
          } else {
            currentActive.active = false;
            clearActivityIds.push(currentActive.id);
            activityId = `g${++seq}`;
            endedCurrentTurn.set(stepId, {name: toolName, target: toolTarget});
            if (errMsg) rememberClosedError(stepId, errMsg, toolName, toolTarget);
          }
        } else {
          if (currentActive) {
            if (currentActive.turn === turn) return {isTool: true, ignored: true, stepId};
            currentActive.active = false;
            clearActivityIds.push(currentActive.id);
          }
          const created = {id: `g${++seq}`, stepId, name: toolName, target: toolTarget, turn, active: true};
          open.push(created);
          if (open.length > 128) {
            const drop = open.findIndex(e => !e.active);
            open.splice(drop >= 0 ? drop : 0, 1);
          }
          activityId = created.id;
        }
      } else if (done && errMsg) {
        rememberClosedError(null, errMsg, toolName, toolTarget);
      }

      return {
        isTool: true,
        ignored: false,
        alreadyEnded,
        stepId,
        done,
        matched: Boolean(matched),
        ownerTurn,
        name: toolName || undefined,
        tool: toolName || 'unknown',
        explicitName,
        ownTarget,
        toolTarget,
        explicitTool,
        activityId,
        clearActivityIds,
        unmatchedConflict
      };
    }
  };
}

const fallbackTrackers = new WeakMap();
const geminiTrackerFor = activity => {
  if (activity.gemini) return activity.gemini;
  let tracker = fallbackTrackers.get(activity);
  if (!tracker) {
    tracker = createGeminiToolTracker();
    fallbackTrackers.set(activity, tracker);
  }
  return tracker;
};

export function geminiWorkActivity(activity, event, {settleOnly = false} = {}) {
  const step = event?.step_update;
  if (!step || typeof step !== 'object' || Array.isArray(step) || step.step_type === 'user_input') return;
  const observed = geminiTrackerFor(activity).observe(step, {settleOnly});
  if (!observed) return;
  if (observed.isTool) {
    if (observed.ignored) return;
    for (const oldId of observed.clearActivityIds) activity.tool(oldId, true);
    if (observed.activityId) activity.tool(observed.activityId, observed.done, 'tool', observed.name);
    return;
  }
  if (settleOnly) return;
  const phase = activity.hasUnnamedTool?.() ? 'tool' : 'active';
  if (typeof step.text_delta === 'string' && step.text_delta) {
    activity.record(phase);
    if (step.step_type === 'agent_response' && step.state === 'DONE' && observed.stepId !== null)
      activity.markStepDone?.(observed.stepId);
  } else if (step.step_type === 'agent_response' && step.state === 'DONE') {
    if (activity.stepDone) activity.stepDone(observed.stepId, phase);
    else activity.record(phase);
  }
}
