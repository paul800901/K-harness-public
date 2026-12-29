import test from 'node:test';
import assert from 'node:assert/strict';
import {createWorkActivity, codexWorkActivity, claudeWorkActivity, geminiWorkActivity} from '../src/work-activity.mjs';
import {
  workStatus,
  workerHealth,
  workerEnded,
  workerPreviewStatus,
  pendingWorkerSummary,
  workerSummaryText,
  QUIET_WORK_MS
} from '../frontend/work-status.mjs';

function fixture() {
  let now = 1000;
  const state = {busy: true, status: 'working'},
    activity = createWorkActivity(state, () => now);
  activity.begin();
  return {
    state,
    activity,
    tick(ms = 1000) {
      now += ms;
      return now;
    },
    get now() {
      return now;
    }
  };
}
test('time passing and status reads never masquerade as fresh native activity', () => {
  const f = fixture();
  assert.equal(f.state.activity.lastEventAt, null);
  assert.match(workStatus(f.state, true, f.now).text, /等待核心回報/);
  codexWorkActivity(f.activity, {method: 'item/reasoning/textDelta', params: {delta: 'thinking'}});
  const last = f.state.activity.lastEventAt;
  f.tick(QUIET_WORK_MS);
  const warning = workStatus(f.state, true, f.now);
  assert.equal(warning.kind, 'warning');
  assert.match(warning.text, /5 分 0 秒無新活動回報/);
  assert.doesNotMatch(warning.text, /執行中|已卡死/);
  for (const method of ['thread/status/changed', 'thread/tokenUsage/updated', 'account/rateLimits/updated', 'ping'])
    codexWorkActivity(f.activity, {method});
  assert.equal(f.state.activity.lastEventAt, last);
  f.tick(86400000);
  assert.match(workStatus(f.state, true, f.now).text, /1 天/);
  codexWorkActivity(f.activity, {method: 'item/agentMessage/delta', params: {delta: 'fresh'}});
  assert.equal(workStatus(f.state, true, f.now).kind, 'running');
  assert.match(workStatus(f.state, true, f.now).text, /最近活動 0 秒前/);
  f.activity.clear();
  assert.match(workStatus(f.state, true, f.now).text, /工作狀態待確認/);
});
test('a self-hosted turn stays in preparation wording until real model output, without claiming a load', () => {
  const f = fixture();
  f.state.provider = 'gemma';
  codexWorkActivity(f.activity, {method: 'turn/started', params: {turn: {id: 't'}}}, {selfHosted: true});
  assert.equal(f.state.activity.phase, 'starting');
  const waiting = workStatus(f.state, true, f.now).text;
  assert.match(waiting, /^正在準備自架模型或等待回覆 · /);
  assert.doesNotMatch(waiting, /已載入|正在載入|執行中/);
  codexWorkActivity(f.activity, {method: 'item/agentMessage/delta', params: {delta: '你好'}}, {selfHosted: true});
  assert.match(workStatus(f.state, true, f.now).text, /^執行中 · /);
  // GPT and other Codex turns keep their existing wording and phase.
  const g = fixture();
  codexWorkActivity(g.activity, {method: 'turn/started', params: {turn: {id: 't'}}});
  assert.equal(g.state.activity.phase, 'active');
  assert.equal(workStatus({...g.state, provider: 'codex', activity: {...g.state.activity, phase: 'starting'}}, true, g.now).text.split(' · ')[0], '等待核心回報');
});

test('overlapping tools retain the original wait until all pending tools finish', () => {
  const f = fixture(),
    emit = (id, done, kind) => {
      f.tick();
      f.activity.tool(id, done, kind);
    };
  emit('a', false, 'worker');
  const first = f.state.activity.phaseSince;
  emit('b', false, 'worker');
  emit('a', false, 'worker');
  assert.equal(f.state.activity.phaseSince, first);
  assert.match(workStatus(f.state, true, f.now).text, /等待子代理回報/);
  emit('a', true);
  assert.equal(f.state.activity.phase, 'worker');
  emit('b', true);
  assert.equal(f.state.activity.phase, 'active');
  f.activity.begin();
  assert.equal(f.state.activity.lastEventAt, null);
});
test('native adapters distinguish model output, tools, compaction, and non-work pulses', () => {
  const f = fixture();
  codexWorkActivity(f.activity, {
    method: 'item/started',
    params: {item: {id: 'w', type: 'mcpToolCall', tool: 'gemini_wait'}}
  });
  assert.equal(f.state.activity.phase, 'worker');
  f.tick();
  codexWorkActivity(f.activity, {
    method: 'item/completed',
    params: {item: {id: 'w', type: 'mcpToolCall', tool: 'gemini_wait'}}
  });
  assert.equal(f.state.activity.phase, 'active');
  f.tick();
  claudeWorkActivity(f.activity, {type: 'assistant', message: {content: [{type: 'tool_use', id: 't', name: 'Read'}]}});
  assert.equal(f.state.activity.phase, 'tool');
  const last = f.state.activity.lastEventAt;
  f.tick();
  for (const message of [
    {type: 'tool_progress', elapsed_time_seconds: 99},
    {type: 'assistant', isReplay: true},
    {type: 'assistant', parent_tool_use_id: 'child'},
    {type: 'system', subtype: 'status', status: 'requesting'}
  ])
    claudeWorkActivity(f.activity, message);
  assert.equal(f.state.activity.lastEventAt, last);
  claudeWorkActivity(f.activity, {type: 'user', message: {content: [{type: 'tool_result', tool_use_id: 't'}]}});
  assert.equal(f.state.activity.phase, 'active');
  f.tick();
  claudeWorkActivity(f.activity, {type: 'system', subtype: 'status', status: 'compacting'});
  assert.equal(f.state.activity.phase, 'compacting');
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: 2, tool_info: {name: 'read_file'}, state: 'RUNNING'}});
  assert.equal(f.state.activity.phase, 'tool');
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: 2, tool_info: {name: 'read_file'}, state: 'DONE'}});
  assert.equal(f.state.activity.phase, 'active');
});
test('connection, retry, user confirmation and terminal states override a generic running indicator', () => {
  const f = fixture();
  f.activity.record();
  assert.match(workStatus(f.state, false, f.now).text, /後端斷線/);
  assert.match(workStatus({...f.state, notices: [{willRetry: true}]}, true, f.now).text, /重連中/);
  assert.equal(workStatus({...f.state, notices: [{willRetry: true, resolved: true}]}, true, f.now).kind, 'running');
  assert.match(workStatus({...f.state, questions: [{}]}, true, f.now).text, /等待你的確認/);
  assert.match(workStatus({...f.state, status: 'offline'}, true, f.now).text, /核心已斷線/);
  assert.equal(workStatus({...f.state, busy: false, status: 'completed'}, true, f.now), null);
  assert.match(workStatus({...f.state, busy: false, status: 'failed'}, true, f.now).text, /工作失敗/);
});

test('the room shows held background work independently of the child-agent count', () => {
  const state = {status: 'completed', backgroundWork: 'agy 背景程序保留中', workers: [{kind: 'command', status: 'running'}]};
  assert.equal(workStatus(state).text, '主代理待命 · agy 背景程序保留中');
  assert.equal(workStatus({...state, backgroundWork: null}), null);
  assert.match(workStatus({...state, questions: [{}]}).text, /等待你的確認.*agy/);
});

test('unowned Gemini history is visible but never counted as current work or reported stopped', () => {
  const old = {conversationId: 'a', provider: 'gemini', status: 'unresolved', settled: false, executionUnowned: true};
  const live = {conversationId: 'a', provider: 'codex', status: 'running', settled: false};
  const note = {
    summary: '人工查核註記：原結果仍未知。',
    evidence: '假資料依據；不證明完成或停止。',
    reviewedAt: '2026-10-07T01:02:03.000Z'
  };
  const reviewed = {...old, reconciliation: note};
  const ownedWithNote = {
    conversationId: 'a',
    provider: 'codex',
    status: 'unresolved',
    settled: false,
    executionUnowned: false,
    reconciliation: note
  };
  assert.equal(workerEnded(reviewed), false);
  assert.equal(reviewed.status, 'unresolved');
  assert.deepEqual(reviewed.reconciliation, note);
  assert.equal(workerHealth(reviewed, true, 1000).text, '已留查核註記 · 原執行結果仍未知');
  assert.equal(
    pendingWorkerSummary([reviewed], true, 1000).historicalUnconfirmed,
    0,
    'noted unowned history leaves historical confirmation count'
  );
  assert.deepEqual(
    pendingWorkerSummary([reviewed, ownedWithNote], true, 1000),
    {count: 1, unknown: 1, quiet: 0, quota: 0, confirmation: 0, healthy: 0, working: 0, waiting: 0, historicalUnconfirmed: 0},
    'a note does not hide or settle a worker that is still owned'
  );
  const oldHealth = workerHealth(old, true, 1000);
  assert.equal(oldHealth.historicalUnconfirmed, true);
  assert.match(oldHealth.text, /舊工單結果待確認/);
  assert.match(oldHealth.text, /重啟後無法確認執行結果/);
  assert.doesNotMatch(oldHealth.text, /已停止|已結束/);
  assert.deepEqual(pendingWorkerSummary([old], true, 1000), {
    count: 0,
    unknown: 0,
    quiet: 0,
    quota: 0,
    confirmation: 0,
    healthy: 0,
    working: 0,
    waiting: 0,
    historicalUnconfirmed: 1
  });
  const idle = {threadId: 'a', status: 'completed', busy: false, workerDetails: [old]};
  const idleStatus = workStatus(idle, true, 1000);
  assert.equal(idleStatus.kind, 'warning');
  assert.match(idleStatus.text, /主代理待命/);
  assert.match(idleStatus.text, /舊工單結果待確認：1 個/);
  assert.doesNotMatch(idleStatus.text, /等待子代理/);
  const mixed = workStatus({...idle, workerDetails: [old, live]}, true, 1000);
  assert.match(mixed.text, /子代理 · 工作中 1/);
  assert.match(mixed.text, /舊工單結果待確認：1 個/);
  assert.doesNotMatch(mixed.text, /子代理未結束：2/);
  assert.equal(pendingWorkerSummary([{...old, settled: true}], true, 1000).historicalUnconfirmed, 0);
  assert.equal(workerEnded({...old, status: 'completed', settled: true}), true);
});

test('an idle main waits visibly for its own children without changing native busy or inferring a dead worker', () => {
  const state = {
      threadId: 'a',
      status: 'completed',
      busy: false,
      workerDetails: [
        {conversationId: 'a', status: 'running', settled: false, activity: {lastEventAt: 1000}},
        {conversationId: 'a', status: 'unresolved', settled: false},
        {conversationId: 'a', status: 'failed', settled: false},
        {conversationId: 'a', status: 'completed', settled: true},
        {conversationId: 'b', status: 'running', settled: false}
      ]
    },
    before = structuredClone(state);
  assert.equal(workStatus(state, true, 1000).text, '主代理待命 · 子代理 · 工作中 1 · 待確認 2');
  const quiet = workStatus(state, true, 1000 + QUIET_WORK_MS);
  assert.equal(quiet.text, '主代理待命 · 子代理 · 暫無新活動 1 · 待確認 2');
  assert.equal(quiet.kind, 'warning');
  assert.deepEqual(state, before, 'display clock cannot launch a turn, settle, stop or retry');
  assert.equal(workStatus({...state, status: 'interrupted'}, true, 1000).text, '已停止 · 子代理 · 工作中 1 · 待確認 2');
  assert.match(workerHealth({status: 'failed', settled: false}).text, /停止尚待確認/);
  assert.equal(workerEnded({status: 'failed', settled: false}), false);
  assert.match(workerHealth({status: 'failed', settled: true}).text, /失敗/);
  assert.match(workerHealth({status: 'running', lastReadAt: new Date().toISOString()}).text, /尚無活動時間/);
  assert.match(workerHealth({status: 'running', activity: {lastEventAt: 1000}}, false, 1001).text, /待確認/);
  assert.match(workerHealth({status: 'running', confirmationReason: '核准'}, true, 1001).text, /等待核准/);
  assert.equal(workStatus({...state, workerDetails: []}), null);
  assert.equal(
    workStatus({...state, workerDetails: [], completionPending: true, goalPending: true}).text,
    '等待結果交接'
  );
});

test('idle healthy children are not confused with approval, unknown, or quiet work', () => {
  const healthy = {
    threadId: 'a',
    status: 'completed',
    busy: false,
    workerDetails: [{conversationId: 'a', status: 'running', settled: false, lastActivityAt: 1000}]
  };
  assert.equal(workStatus(healthy, true, 1001).text, '主代理待命 · 子代理 · 工作中 1');
  const mixed = {
    ...healthy,
    workerDetails: [
      ...healthy.workerDetails,
      {conversationId: 'a', status: 'running', settled: false, confirmationReason: '原生核准'},
      {conversationId: 'a', status: 'unresolved', settled: false}
    ]
  };
  const mixedStatus = workStatus(mixed, true, 1001);
  assert.equal(mixedStatus.text, '主代理待命 · 子代理 · 工作中 1 · 待核准／回答 1 · 待確認 1');
  const quiet = workStatus(
    {...healthy, workerDetails: [{conversationId: 'a', status: 'running', settled: false, lastActivityAt: 1000}]},
    true,
    1000 + QUIET_WORK_MS
  );
  assert.equal(quiet.text, '主代理待命 · 子代理 · 暫無新活動 1');
  assert.doesNotMatch(quiet.text, /工作中/);
});

test('owned unknown workers stay visible without claiming execution or completion', () => {
  const row = {conversationId: 'a', status: 'unresolved', settled: false};
  const state = {threadId: 'a', status: 'completed', busy: false, workerDetails: [row]},
    before = structuredClone(state);
  assert.deepEqual(workStatus(state, true, 1000), {kind: 'warning', text: '主代理待命 · 子代理 · 待確認 1'});
  assert.equal(pendingWorkerSummary(state.workerDetails, true, 1000).count, 1);
  assert.equal(workerEnded(row), false);
  assert.deepEqual(state, before, 'unknown rendering must not settle, stop, discard or replay a row');
  assert.doesNotMatch(workStatus(state, true, 1000).text, /未結束|仍在工作|工作中|已完成|已停止/);
  assert.equal(
    workStatus({...state, status: 'interrupted'}, true, 1000).text,
    '已停止 · 子代理 · 待確認 1',
    'main stop is not child settlement'
  );
});

test('worker summary separates native execution, waits, approval, and uncertainty', () => {
  const rows = [
    {status: 'running', settled: false, lastActivityAt: 1000},
    {status: 'running', settled: false, lastActivityAt: 1000, activity: {phase: 'tool'}},
    {status: 'running', settled: false, lastActivityAt: 1000, activity: {phase: 'worker'}},
    {status: 'pending', settled: false},
    {status: 'starting', settled: false},
    {status: 'running', settled: false, confirmationReason: '核准'},
    {status: 'unresolved', settled: false},
    {status: 'failed', settled: false},
    {status: 'running', settled: false, lastActivityAt: 0},
    {status: 'completed', settled: true}
  ];
  assert.deepEqual(pendingWorkerSummary(rows, true, QUIET_WORK_MS), {
    count: 9,
    unknown: 2,
    quiet: 1,
    quota: 0,
    confirmation: 1,
    healthy: 5,
    working: 1,
    waiting: 4,
    historicalUnconfirmed: 0
  });
  const state = {
    threadId: 'a',
    busy: false,
    status: 'completed',
    workerDetails: rows.map(row => ({...row, conversationId: 'a'}))
  };
  assert.equal(workStatus(state, true, QUIET_WORK_MS).text, '主代理待命 · 子代理 · 工作中 1 · 等待 4 · 待核准／回答 1 · 暫無新活動 1 · 待確認 2');
  const disconnected = pendingWorkerSummary(rows, false, QUIET_WORK_MS);
  assert.equal(disconnected.count, 9);
  assert.equal(disconnected.unknown, 9);
  assert.equal(disconnected.working, 0);
  assert.equal(disconnected.waiting, 0);
});

test('quick and main summaries share wording without changing per-row detail or hiding disconnected rows', () => {
  const rows = [
    {conversationId: 'a', status: 'running', settled: false, lastActivityAt: 1000},
    {conversationId: 'a', status: 'pending', settled: false},
    {conversationId: 'a', status: 'unresolved', settled: false}
  ];
  const state = {threadId: 'a', status: 'completed', busy: false, workerDetails: rows};
  const text = workerSummaryText(pendingWorkerSummary(rows, true, 1000));
  assert.equal(text, '子代理 · 工作中 1 · 等待 1 · 待確認 1');
  assert.equal(workStatus(state, true, 1000).text, `主代理待命 · ${text}`);
  assert.deepEqual(
    rows.map(row => workerPreviewStatus(row, true, 1000)),
    ['執行中', '等待', '待確認']
  );
  assert.equal(
    workerPreviewStatus({...rows[0], confirmationReason: '回答'}, true, 1000),
    '等待核准／回答',
    'existing approval/answer detail remains distinct from execution'
  );
  assert.equal(workerSummaryText(pendingWorkerSummary(rows, false, 1000)), '子代理 · 待確認 3');
  assert.equal(workStatus({...state, workerConnection: 'failed'}, true, 1000).text, '主代理待命 · 子代理 · 待確認 3');
  for (const status of ['offline', 'error', 'uncertain', 'connecting']) {
    const disconnected = workStatus({...state, status}, true, 1000);
    assert.match(disconnected.text, /子代理 · 待確認 3$/);
    assert.doesNotMatch(disconnected.text, /工作中|子代理未結束/);
  }
  assert.equal(
    workerSummaryText(
      pendingWorkerSummary(
        rows.map(row => ({...row, settled: true})),
        true,
        1000
      )
    ),
    '',
    'only native settlement removes rows'
  );
});

test('unchanged Gemini tool status pulses never refresh worker activity', () => {
  const f = fixture(),
    pulse = {step_update: {step_index: 3, tool_info: {name: 'read_file'}, state: 'RUNNING'}};
  geminiWorkActivity(f.activity, pulse);
  const first = f.state.activity.lastEventAt;
  f.tick(QUIET_WORK_MS);
  geminiWorkActivity(f.activity, pulse);
  assert.equal(f.state.activity.lastEventAt, first);
  assert.equal(workerHealth({status: 'running', activity: f.state.activity}, true, f.now).quiet, true);
  geminiWorkActivity(f.activity, {step_update: {step_index: 3, tool_info: {name: 'read_file'}, state: 'DONE'}});
  assert.equal(workerHealth({status: 'running', activity: f.state.activity}, true, f.now).quiet, undefined);
});

test('pendingTool pairs the oldest unfinished tool name with its own start and survives model text', () => {
  const f = fixture();
  f.tick();
  f.activity.tool('cmd', false, 'tool', 'run_command');
  const commandStart = f.now;
  f.tick();
  f.activity.tool('read', false, 'tool', 'read_file');
  f.tick();
  f.activity.tool('read', true, 'tool', 'read_file');
  assert.equal(f.state.activity.lastToolName, 'read_file');
  assert.deepEqual(f.state.activity.pendingTool, {name: 'run_command', since: commandStart});
  f.tick();
  f.activity.record('active');
  assert.equal(f.state.activity.phase, 'active');
  assert.deepEqual(f.state.activity.pendingTool, {name: 'run_command', since: commandStart}, 'model text is not a finish');
  f.tick();
  f.activity.tool('cmd', true, 'tool', 'run_command');
  assert.equal(f.state.activity.pendingTool, undefined);
  f.activity.tool('wait', false, 'worker', 'luna_wait');
  f.activity.begin();
  assert.equal(f.state.activity.pendingTool, undefined);
});

test('a tool name that arrives after its first running status still becomes pendingTool without counting as progress', () => {
  const f = fixture();
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: 7, state: 'RUNNING', tool_info: {}}});
  const since = f.now,
    lastEventAt = f.state.activity.lastEventAt;
  assert.equal(f.state.activity.pendingTool, undefined);
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: 7, state: 'RUNNING', tool_info: {name: 'run_command'}}});
  assert.deepEqual(f.state.activity.pendingTool, {name: 'run_command', since});
  assert.equal(f.state.activity.lastEventAt, lastEventAt, 'a repeated status is not new output');
});

test('Gemini activity clears failed/canceled tools, tracks tool-only steps, and records done agent_response without faking active pulses', () => {
  const f = fixture();
  // User input echo (even with text_delta) and empty ACTIVE agent_response are not model progress.
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: 0, state: 'DONE', step_type: 'user_input'}});
  geminiWorkActivity(f.activity, {
    step_update: {step_index: 0, state: 'DONE', step_type: 'user_input', text_delta: 'delegated task echo'}
  });
  geminiWorkActivity(f.activity, {step_update: {step_index: 1, state: 'ACTIVE', step_type: 'agent_response'}});
  assert.equal(f.state.activity.lastEventAt, null);

  // A thinking-only agent_response step completing with DONE (no text_delta) is real progress,
  // and repeated DONE for the same step_index does not refresh lastEventAt.
  f.tick();
  geminiWorkActivity(f.activity, {
    step_update: {step_index: 1, state: 'DONE', step_type: 'agent_response', usage: {thinking_tokens: 4200}}
  });
  const firstDone = f.now;
  assert.equal(f.state.activity.lastEventAt, firstDone);
  assert.equal(f.state.activity.phase, 'active');
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: 1, state: 'DONE', step_type: 'agent_response'}});
  assert.equal(f.state.activity.lastEventAt, firstDone, 'duplicate agent_response DONE must not refresh activity');

  // Text-bearing agent_response DONE also suppresses a trailing duplicate empty DONE for the same step.
  f.tick();
  geminiWorkActivity(f.activity, {
    step_update: {step_index: 6, state: 'DONE', step_type: 'agent_response', text_delta: 'hi'}
  });
  const textDone = f.now;
  assert.equal(f.state.activity.lastEventAt, textDone);
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: 6, state: 'DONE', step_type: 'agent_response'}});
  assert.equal(f.state.activity.lastEventAt, textDone);

  // Tool steps identified by step_type/tool_name without tool_info are tracked and deduped.
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command'}});
  const toolStart = f.now;
  assert.equal(f.state.activity.phase, 'tool');
  assert.deepEqual(f.state.activity.pendingTool, {name: 'run_command', since: toolStart});
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command'}});
  assert.equal(f.state.activity.lastEventAt, toolStart, 'repeated ACTIVE tool pulse is not new progress');

  // Non-DONE terminal tool states clear pendingTool even without tool_info.error.
  for (const [idx, state] of [
    [2, 'ERROR'],
    [3, 'FAILED'],
    [4, 'CANCELED'],
    [5, 'CANCELLED']
  ]) {
    if (idx > 2) {
      f.tick();
      geminiWorkActivity(f.activity, {
        step_update: {step_index: idx, state: 'ACTIVE', tool_info: {name: `tool_${idx}`}}
      });
      assert.equal(f.state.activity.pendingTool?.name, `tool_${idx}`);
    }
    f.tick();
    geminiWorkActivity(f.activity, {
      step_update: {step_index: idx, state, tool_info: {name: idx === 2 ? 'run_command' : `tool_${idx}`}}
    });
    assert.equal(f.state.activity.pendingTool, undefined, `state ${state} must clear pendingTool`);
    assert.equal(f.state.activity.phase, 'active');
  }

  // Minimal follow-up for a tracked tool (step_index + state/error only, no tool_info/step_type/tool_name)
  // still clears pendingTool and ignores repeated ACTIVE pulses.
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: 7, state: 'ACTIVE', tool_info: {name: 'read_file'}}});
  const trackedStart = f.now;
  assert.equal(f.state.activity.pendingTool?.name, 'read_file');
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: 7, state: 'ACTIVE'}});
  assert.equal(f.state.activity.lastEventAt, trackedStart);
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: 7, state: 'ERROR', error: 'boom'}});
  assert.equal(f.state.activity.pendingTool, undefined);
  assert.equal(f.state.activity.phase, 'active');

  // An unnamed unfinished tool keeps phase === 'tool' even across subsequent agent_response updates,
  // returning to 'active' only after the tool itself ends.
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: 8, state: 'ACTIVE', step_type: 'tool'}});
  const unnamedStart = f.now;
  assert.equal(f.state.activity.phase, 'tool');
  assert.equal(f.state.activity.pendingTool, undefined);
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: 9, state: 'DONE', step_type: 'agent_response'}});
  assert.equal(f.state.activity.phase, 'tool');
  assert.equal(f.state.activity.phaseSince, unnamedStart);
  assert.equal(f.state.activity.lastEventAt, f.now);
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: 10, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'working'}});
  assert.equal(f.state.activity.phase, 'tool');
  assert.equal(f.state.activity.lastEventAt, f.now);
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: 8, state: 'DONE'}});
  assert.equal(f.state.activity.phase, 'active');

  // Once a tool has finished in this turn, a late metadata/name-only update (or stale ACTIVE)
  // for the same step_index must not re-open pendingTool or revert to tool phase.
  const afterToolDone = f.state.activity.lastEventAt;
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: 7, tool_name: 'read_file'}});
  geminiWorkActivity(f.activity, {step_update: {step_index: 7, tool_info: {name: 'read_file'}}});
  geminiWorkActivity(f.activity, {step_update: {step_index: 8, state: 'ACTIVE', tool_name: 'late_tool'}});
  assert.equal(f.state.activity.pendingTool, undefined);
  assert.equal(f.state.activity.phase, 'active');
  assert.equal(f.state.activity.lastEventAt, afterToolDone);

  // A result event alone does not reset ended tool or done-step tracking (preventing late metadata
  // between result and the next turn from resurrecting pendingTool); only explicit resetSteps() does.
  geminiWorkActivity(f.activity, {event: 'result', result: {status: 'SUCCESS', response: '{"k_worker_question":"?"}', num_turns: 1}});
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: 7, tool_name: 'read_file'}});
  geminiWorkActivity(f.activity, {step_update: {step_index: 1, state: 'DONE', step_type: 'agent_response'}});
  assert.equal(f.state.activity.pendingTool, undefined);
  assert.equal(f.state.activity.lastEventAt, afterToolDone);

  // Explicit resetSteps() (called when the next turn is actually dispatched) allows reused step_index progress.
  f.activity.resetSteps();
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: 1, state: 'DONE', step_type: 'agent_response'}});
  assert.equal(f.state.activity.lastEventAt, f.now);

  // settleOnly mode clears an already-tracked running tool on DONE, while ignoring new starts, late names and text.
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: 20, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command'}});
  assert.equal(f.state.activity.pendingTool?.name, 'run_command');
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: 21, state: 'ACTIVE', step_type: 'tool', tool_name: 'ignored'}}, {settleOnly: true});
  geminiWorkActivity(f.activity, {step_update: {step_index: 22, state: 'DONE', step_type: 'agent_response'}}, {settleOnly: true});
  assert.equal(f.state.activity.pendingTool?.name, 'run_command');
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: 20, state: 'DONE', step_type: 'tool', tool_name: 'run_command'}}, {settleOnly: true});
  assert.equal(f.state.activity.pendingTool, undefined);
  assert.equal(f.state.activity.phase, 'active');
  const settledAt = f.state.activity.lastEventAt;
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: 20, tool_name: 'run_command'}}, {settleOnly: true});
  assert.equal(f.state.activity.pendingTool, undefined);
  // Non-object or array tool_info (e.g. malformed string or []) must not enter tool phase.
  const beforeBadTool = f.state.activity.lastEventAt;
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: 25, state: 'ACTIVE', tool_info: 'bad'}});
  geminiWorkActivity(f.activity, {step_update: {step_index: 26, state: 'ACTIVE', tool_info: []}});
  assert.equal(f.state.activity.phase, 'active');
  assert.equal(f.state.activity.lastEventAt, beforeBadTool);

  // Malformed step_index ([1] or {toString: null}) must neither clear real step 1 nor throw.
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: 1, state: 'ACTIVE', tool_info: {name: 'read_file'}}});
  const realStep1At = f.state.activity.lastEventAt;
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: [1], state: 'DONE', step_type: 'tool'}});
  geminiWorkActivity(f.activity, {step_update: {step_index: {toString: null}, state: 'DONE', step_type: 'tool'}});
  assert.equal(f.state.activity.pendingTool?.name, 'read_file');
  assert.equal(f.state.activity.lastEventAt, realStep1At);
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: 1, state: 'DONE'}});
  assert.equal(f.state.activity.pendingTool, undefined);

  // Reusing an active step_index across turns replaces pendingTool cleanly; late named DONE/ACTIVE
  // from the superseded Turn 1 tool must not clear or overwrite Turn 2's tool.
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: 30, state: 'ACTIVE', tool_info: {name: 'read_file'}}});
  assert.equal(f.state.activity.pendingTool?.name, 'read_file');
  f.activity.resetSteps();
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: 30, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command'}});
  const reusedAt = f.state.activity.lastEventAt;
  assert.equal(f.state.activity.pendingTool?.name, 'run_command');
  assert.equal(f.state.activity.lastToolName, 'run_command');
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: 30, state: 'DONE', step_type: 'tool', tool_name: 'read_file'}});
  geminiWorkActivity(f.activity, {step_update: {step_index: 30, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_file'}});
  assert.equal(f.state.activity.pendingTool?.name, 'run_command');
  assert.equal(f.state.activity.lastEventAt, reusedAt);
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: 30, state: 'FAILED'}});
  assert.equal(f.state.activity.pendingTool, undefined);
  assert.equal(f.state.activity.phase, 'active');

  // Same-name different-target reuse across turns: Turn 1 run_command(A) DONE must not clear Turn 2 run_command(C).
  f.tick();
  geminiWorkActivity(f.activity, {
    step_update: {step_index: 31, state: 'ACTIVE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo A'}}}
  });
  f.activity.resetSteps();
  f.tick();
  geminiWorkActivity(f.activity, {
    step_update: {step_index: 31, state: 'ACTIVE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo C'}}}
  });
  const cmdCStart = f.state.activity.lastEventAt;
  assert.equal(f.state.activity.pendingTool?.name, 'run_command');
  f.tick();
  geminiWorkActivity(f.activity, {
    step_update: {step_index: 31, state: 'DONE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo A'}}}
  });
  assert.equal(f.state.activity.pendingTool?.name, 'run_command');
  assert.equal(f.state.activity.pendingTool?.since, cmdCStart);
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: 31, state: 'DONE'}});
  assert.equal(f.state.activity.pendingTool, undefined);

  // Turn 1 tool DONE arriving AFTER resetSteps() and BEFORE Turn 2 reuses the same step_index
  // must NOT mark that step_index as ended in Turn 2.
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: 32, state: 'ACTIVE', tool_info: {name: 'read_file'}}});
  f.activity.resetSteps();
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: 32, state: 'DONE', tool_info: {name: 'read_file'}}});
  assert.equal(f.state.activity.pendingTool, undefined);
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: 32, state: 'ACTIVE', tool_info: {name: 'run_command'}}});
  assert.equal(f.state.activity.pendingTool?.name, 'run_command');
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: 32, state: 'DONE'}});
  assert.equal(f.state.activity.pendingTool, undefined);

  // Duplicate DONE for an already-ended tool in the same turn must not refresh lastEventAt.
  const afterStep32Done = f.state.activity.lastEventAt;
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: 32, state: 'DONE', tool_info: {name: 'run_command'}}});
  assert.equal(f.state.activity.lastEventAt, afterStep32Done);
  assert.equal(f.state.activity.pendingTool, undefined);

  // Duplicate Turn 1 DONE arriving in Turn 2 before Turn 2 launches a different tool on the same step_index
  // must not block Turn 2's tool from being tracked.
  f.tick();
  geminiWorkActivity(f.activity, {
    step_update: {step_index: 33, state: 'ACTIVE', tool_info: {name: 'read_file', parameters: {FilePath: 'old.txt'}}}
  });
  geminiWorkActivity(f.activity, {
    step_update: {step_index: 33, state: 'DONE', tool_info: {name: 'read_file', parameters: {FilePath: 'old.txt'}}}
  });
  f.activity.resetSteps();
  f.tick();
  geminiWorkActivity(f.activity, {
    step_update: {step_index: 33, state: 'DONE', tool_info: {name: 'read_file', parameters: {FilePath: 'old.txt'}}}
  });
  f.tick();
  geminiWorkActivity(f.activity, {
    step_update: {step_index: 33, state: 'ACTIVE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo new'}}}
  });
  assert.equal(f.state.activity.pendingTool?.name, 'run_command');
  f.tick();
  geminiWorkActivity(f.activity, {step_update: {step_index: 33, state: 'DONE'}});
  assert.equal(f.state.activity.pendingTool, undefined);

  // Turn 1 ACTIVE tool superseded directly by a Turn 2 single-shot DONE of a different tool clears pendingTool.
  f.tick();
  geminiWorkActivity(f.activity, {
    step_update: {step_index: 34, state: 'ACTIVE', tool_info: {name: 'read_file', parameters: {FilePath: 'old.txt'}}}
  });
  assert.equal(f.state.activity.pendingTool?.name, 'read_file');
  f.activity.resetSteps();
  f.tick();
  geminiWorkActivity(f.activity, {
    step_update: {step_index: 34, state: 'DONE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo quick'}}}
  });
  assert.equal(f.state.activity.pendingTool, undefined);
  assert.equal(f.state.activity.phase, 'active');
  assert.equal(f.state.activity.lastToolName, 'run_command');

  // Shared activity.tool() (used by DeepSeek/Grok ACP) keeps original since/lastEventAt when only
  // a running tool's display title changes, so 5-minute quiet watch is never delayed.
  f.tick();
  f.activity.tool('acp-call-1', false, 'tool', 'Initial ACP title');
  const acpStart = f.state.activity.lastEventAt;
  f.tick();
  f.activity.tool('acp-call-1', false, 'tool', 'Updated ACP title');
  assert.equal(f.state.activity.lastEventAt, acpStart);
  assert.equal(f.state.activity.pendingTool?.since, acpStart);
  assert.equal(f.state.activity.pendingTool?.name, 'Initial ACP title');
});

test('Gemini quiet reasoning can complete normally, while quota, real questions and stopped attempts are distinct', () => {
  const last = Date.parse('2026-12-28T18:43:24Z'), now = last + 408000;
  const running = {status: 'running', settled: false, provider: 'gemini', lastActivityAt: last};
  assert.equal(workerPreviewStatus(running, true, now), '暫無新活動');
  assert.doesNotMatch(workerHealth(running, true, now).text, /卡住|耗盡|待確認/);
  const limited = {...running, inspection: {kind: 'quota', until: now + 60000}};
  assert.equal(workerPreviewStatus(limited, true, now), '額度已用完');
  assert.match(workerHealth(limited, true, now).text, /尚未確認停止/);
  assert.match(workerHealth({...limited, inspection: {...limited.inspection, attemptSettled: true}}, true, now).text, /本次執行已結束/);
  assert.equal(workerPreviewStatus(limited, true, now + 60000), '暫無新活動');
  assert.equal(workerPreviewStatus({...limited, pendingQuestion: {id: 'q'}}, true, now), '等待主代理回答');
  assert.equal(workerHealth({...running, status: 'completed', settled: true}, true, last + 536000).text, '已完成');
});
