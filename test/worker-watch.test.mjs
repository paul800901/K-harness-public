import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createWorkerWatch,
  discardStaleWorkerNotices,
  workerNeedsAttention,
  workerNoticeCurrent,
  workerNoticeKey,
  workerNoticeText,
  workerObservation
} from '../src/worker-watch.mjs';

test('worker observations separate local ownership, quiet duration and terminal evidence without a fake heartbeat', () => {
  const row = {status: 'running', settled: false, startedAt: 0, lastActivityAt: 100};
  const first = workerObservation(row, {owned: true, now: 200});
  assert.equal(first.execution, 'owned-pending');
  assert.equal(first.activity, 'recent');
  assert.equal(first.quietForMs, 100);
  const quiet = workerObservation(row, {owned: true, now: 300100});
  assert.equal(quiet.activity, 'quiet');
  assert.equal(row.lastActivityAt, 100);
  assert.match(quiet.guidance, /不等於卡死/);
  const unowned = workerObservation({...row, executionUnowned: true}, {now: 300100});
  assert.equal(unowned.execution, 'unconfirmed');
  assert.equal(workerObservation({...row, waitingForApproval: 1}, {owned: true, now: 300100}).activity, 'approval');
  assert.equal(workerObservation({...row, status: 'completed', settled: true}, {now: 300100}).activity, 'terminal');
  assert.equal(workerObservation({status: 'unresolved'}, {now: 1}).quietForMs, null);
});

const flush = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};
test('unsettled failure and unresolved records use status-notice identity, not completion identity', () => {
  for (const status of ['failed', 'unresolved']) {
    const queued = {requestId: 'job', status, settled: false};
    assert.equal(workerNeedsAttention(queued), true);
    assert.equal(workerNoticeKey(queued), 'unconfirmed:job');
    assert.match(workerNoticeText([queued]), /不是完成通知/);
    assert.equal(workerNoticeKey({...queued, status: 'completed', settled: true}), 'job');
    assert.equal(workerNoticeText([{...queued, status: 'completed', settled: true}]).includes('狀態通知'), false);
  }
});
test('stale unknown notices are suppressed when the current record settled, became unowned, or disappeared', () => {
  const queued = {requestId: 'job', status: 'unresolved', settled: false};
  assert.equal(workerNoticeCurrent(queued, {...queued}), true);
  assert.equal(workerNoticeCurrent(queued, {...queued, status: 'completed', settled: true}), false);
  assert.equal(workerNoticeCurrent(queued, {...queued, executionUnowned: true}), false);
  assert.equal(workerNoticeCurrent(queued, undefined), false);
});
test('question notices identify the current request and question independently of quiet status and completion', () => {
  const running = {requestId: 'job', parentId: 'parent', status: 'running', settled: false};
  const question = {...running, pendingQuestion: {id: 'first-id', text: 'Which input should I use?'}};
  const following = {...running, pendingQuestion: {id: 'second-id', text: question.pendingQuestion.text}};
  const quiet = {...running, inspection: {noticeId: 'quiet', lastActivityAt: 10}};
  const completed = {...running, settled: true, status: 'completed'};

  assert.equal(workerNeedsAttention(question), true);
  assert.match(workerNoticeKey(question), /^question-[a-f0-9]{64}$/u);
  assert.notEqual(workerNoticeKey(question), workerNoticeKey(following));
  assert.notEqual(workerNoticeKey(question), workerNoticeKey(completed));
  assert.equal(workerNoticeCurrent(question, {...question, lastActivityAt: 42}), true);
  for (const live of [
    running,
    following,
    completed,
    {...question, parentId: 'different-parent'},
    {...question, requestId: 'different-job'},
    {...question, cancelRequested: true},
    {...question, executionUnowned: true},
    undefined
  ])
    assert.equal(workerNoticeCurrent(question, live), false);
  assert.equal(workerNoticeCurrent(quiet, {...quiet, pendingQuestion: question.pendingQuestion}), false);
  const text = workerNoticeText([question], 'gemini_answer');
  assert.match(text, /gemini_answer/);
  assert.match(text, /"questionId":"first-id"/);
  assert.doesNotMatch(text, /狀態通知|完成通知/);

  const batch = [question, completed],
    results = [{requestId: 'job', pendingQuestion: question.pendingQuestion}, {requestId: 'job', settled: true}],
    notifications = Object.fromEntries(batch.map(row => [workerNoticeKey(row), 'delivery-attempted']));
  discardStaleWorkerNotices(batch, results, [completed], notifications);
  assert.deepEqual(batch, [completed]);
  assert.deepEqual(results, [{requestId: 'job', settled: true}]);
  assert.deepEqual(notifications, {job: 'delivery-attempted'});
});
function setup(t) {
  t.mock.timers.enable({apis: ['setTimeout']});
  let now = 0,
    reads = 0;
  const notices = [],
    records = new Map();
  const watch = createWorkerWatch({
    now: () => now,
    quietMs: 300000,
    inspect: async ({requestId}) => {
      reads++;
      return records.get(requestId);
    },
    publish: (id, inspection) => {
      records.get(id).inspection = inspection;
      notices.push(structuredClone(records.get(id)));
    }
  });
  const add = (id = 'job', extra = {}) => {
    const record = {
      requestId: id,
      parentId: 'parent',
      provider: 'codex',
      status: 'running',
      settled: false,
      startedAt: 0,
      ...extra
    };
    records.set(id, record);
    watch.observe(record);
    return record;
  };
  const tick = async ms => {
    now += ms;
    t.mock.timers.tick(ms);
    await flush();
  };
  t.after(() => watch.clear());
  return {watch, records, notices, add, tick, reads: () => reads};
}
test('runtime checks only after genuine silence and keeps one quiet notice across long commands', async t => {
  const f = setup(t),
    record = f.add();
  await f.tick(299999);
  assert.equal(f.reads(), 0);
  await f.tick(1);
  assert.equal(f.reads(), 1);
  const first = f.notices[0];
  await f.tick(300000);
  assert.equal(f.reads(), 2);
  assert.equal(f.notices.at(-1).inspection.noticeId, first.inspection.noticeId);
  record.lastReadAt = 600000;
  f.watch.observe(record);
  await f.tick(300000);
  assert.equal(f.reads(), 3, 'status/readback clocks are not progress');
  record.lastActivityAt = 900000;
  f.watch.observe(record);
  assert.equal(record.inspection, undefined);
  assert.equal(workerNoticeCurrent(first, record), false);
  await f.tick(300000);
  assert.equal(
    f.notices.at(-1).inspection.noticeId,
    first.inspection.noticeId,
    'new quiet command must not repeatedly wake the LLM'
  );
  assert.equal(
    workerNoticeCurrent(first, record),
    false,
    'old episode queue is invalid even with the same durable notice id'
  );
  record.status = 'unresolved';
  await f.tick(300000);
  assert.notEqual(record.inspection.noticeId, first.inspection.noticeId);
  record.status = 'running';
  record.toolErrors = ['tool failed'];
  await f.tick(300000);
  assert.notEqual(record.inspection.noticeId, first.inspection.noticeId, 'new diagnostic warrants attention');
  record.settled = true;
  f.watch.observe(record);
  assert.equal(workerNoticeCurrent(first, record), false);
  assert.equal(workerNoticeKey(record), 'job');
  const reads = f.reads();
  await f.tick(86400000);
  assert.equal(f.reads(), reads);
});
test('worker clocks are independent and approvals suspend observation', async t => {
  const f = setup(t),
    one = f.add('one');
  await f.tick(100000);
  const two = f.add('two');
  two.lastActivityAt = 100000;
  f.watch.observe(two);
  one.waitingForApproval = true;
  f.watch.observe(one);
  await f.tick(300000);
  assert.deepEqual(
    f.notices.map(x => x.requestId),
    ['two']
  );
  delete one.waitingForApproval;
  one.lastActivityAt = 400000;
  f.watch.observe(one);
  await f.tick(299999);
  assert.equal(
    f.notices.some(x => x.requestId === 'one'),
    false
  );
  await f.tick(1);
  assert.equal(
    f.notices.some(x => x.requestId === 'one'),
    true
  );
});
test('a live question suspends quiet observation until the worker receives an answer', async t => {
  const f = setup(t),
    record = f.add();
  record.pendingQuestion = {id: 'question-id', text: 'Which input?'};
  f.watch.observe(record);
  await f.tick(600000);
  assert.equal(f.reads(), 0);
  assert.deepEqual(f.notices, []);
  delete record.pendingQuestion;
  record.lastActivityAt = 600000;
  f.watch.observe(record);
  await f.tick(300000);
  assert.equal(f.reads(), 1);
  assert.equal(f.notices.length, 1);
});
test('late inspection after forget or clear never publishes, and failed reads stay unknown', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  let resolve;
  const notices = [];
  let record = {requestId: 'job', parentId: 'p', provider: 'codex', startedAt: 0, status: 'running'};
  const watch = createWorkerWatch({
    now: () => 0,
    quietMs: 10,
    inspect: () => new Promise(r => (resolve = r)),
    publish: (_, inspection) => notices.push(inspection)
  });
  t.after(() => watch.clear());
  watch.observe(record);
  t.mock.timers.tick(10);
  watch.forget('job');
  resolve(record);
  await flush();
  assert.equal(notices.length, 0);
  watch.observe(record);
  t.mock.timers.tick(10);
  watch.clear();
  resolve(record);
  await flush();
  assert.equal(notices.length, 0);
  const failed = createWorkerWatch({
    now: () => 0,
    quietMs: 10,
    inspect: async () => {
      throw Error('offline');
    },
    publish: (_, inspection) => notices.push(inspection)
  });
  t.after(() => failed.clear());
  failed.observe(record);
  t.mock.timers.tick(10);
  await flush();
  assert.equal(notices.at(-1).statusObserved, 'unresolved');
  assert.match(notices.at(-1).reason, /未停止或重送/);
});

test('quiet notice names an unfinished tool as evidence without changing notice identity', async t => {
  const f = setup(t),
    plain = f.add('plain'),
    waiting = f.add('waiting');
  waiting.activity = {startedAt: 0, lastEventAt: 0, phase: 'active', phaseSince: 0, lastToolName: 'read_file', pendingTool: {name: 'run_command', since: 0}};
  waiting.lastActivityAt = 0;
  f.watch.observe(waiting);
  await f.tick(300000);
  const byId = id => f.notices.find(notice => notice.requestId === id).inspection;
  assert.equal(byId('plain').pendingTool, undefined);
  assert.doesNotMatch(byId('plain').reason, /最後收到的工具/);
  assert.deepEqual(byId('waiting').pendingTool, {name: 'run_command', since: 0});
  assert.match(byId('waiting').reason, /run_command 已約 5 分鐘未結束/);
  assert.match(byId('waiting').reason, /常駐服務/);
  const firstId = byId('plain').noticeId;
  plain.activity = {...waiting.activity};

  await f.tick(300000);
  assert.equal(f.notices.filter(n => n.requestId === 'plain').at(-1).inspection.noticeId, firstId, 'tool evidence alone does not re-wake the parent');
  assert.match(workerNoticeText([waiting]), /pendingTool/);
});

test('Gemini pure reasoning waits 10 minutes before waking parent while other cores stay at 5 minutes', async t => {
  const f = setup(t);
  const gemini = f.add('gemini-think', {provider: 'gemini', activity: {startedAt: 0, lastEventAt: 0, phase: 'active', phaseSince: 0}});
  for (const provider of ['codex', 'claude', 'grok', 'deepseek', 'api']) f.add(`${provider}-think`, {provider});

  await f.tick(299999);
  assert.equal(f.notices.length, 0);
  await f.tick(1);
  assert.deepEqual(
    f.notices.map(n => n.requestId).sort(),
    ['api-think', 'claude-think', 'codex-think', 'deepseek-think', 'grok-think'],
    'all non-Gemini cores still wake at 5 minutes'
  );
  // Direct observation remains honest about elapsed silence (no fake recent state).
  assert.equal(workerObservation(gemini, {owned: true, now: 300000}).activity, 'quiet');

  await f.tick(299999);
  assert.equal(
    f.notices.some(n => n.requestId === 'gemini-think'),
    false,
    'Gemini pure reasoning stays quiet through 9m59.999s'
  );
  await f.tick(1);
  const geminiNotices = f.notices.filter(n => n.requestId === 'gemini-think');
  assert.equal(geminiNotices.length, 1);
  assert.equal(geminiNotices[0].inspection.checkedAt, 600000);
  assert.equal(geminiNotices[0].inspection.source, 'K-owned agy run');

  // Post-publish rechecks continue every 5 minutes without changing noticeId.
  await f.tick(300000);
  const rechecked = f.notices.filter(n => n.requestId === 'gemini-think');
  assert.equal(rechecked.length, 2);
  assert.equal(rechecked[1].inspection.noticeId, geminiNotices[0].inspection.noticeId);
});

test('Gemini still wakes at 5 minutes for unfinished tools, tool phase, diagnostics, starting or unresolved status', async t => {
  const f = setup(t);
  f.add('gemini-pending-tool', {
    provider: 'gemini',
    activity: {startedAt: 0, lastEventAt: 0, phase: 'active', phaseSince: 0, pendingTool: {name: 'run_command', since: 0}}
  });
  f.add('gemini-unnamed-tool', {
    provider: 'gemini',
    activity: {startedAt: 0, lastEventAt: 0, phase: 'tool', phaseSince: 0}
  });
  f.add('gemini-tool-error', {provider: 'gemini', toolErrors: [{tool: 'run_command', error: 'exit 1'}]});
  f.add('gemini-denied', {provider: 'gemini', deniedTools: [{tool: 'write_file', target: '../out'}]});
  f.add('gemini-starting', {provider: 'gemini', status: 'starting'});
  f.add('gemini-unresolved', {provider: 'gemini', status: 'unresolved'});
  f.add('gemini-clean', {provider: 'gemini', activity: {startedAt: 0, lastEventAt: 0, phase: 'starting', phaseSince: 0}});

  await f.tick(300000);
  assert.deepEqual(
    f.notices.map(n => n.requestId).sort(),
    [
      'gemini-denied',
      'gemini-pending-tool',
      'gemini-starting',
      'gemini-tool-error',
      'gemini-unnamed-tool',
      'gemini-unresolved'
    ]
  );
  await f.tick(300000);
  assert.equal(
    f.notices.some(n => n.requestId === 'gemini-clean'),
    true
  );
});

test('Gemini quiet deadline tightens immediately on diagnostics, relaxes on start, and never loops on inspect throw', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  let now = 0,
    reads = 0,
    failInspect = false;
  const notices = [],
    records = new Map();
  const watch = createWorkerWatch({
    now: () => now,
    quietMs: 300000,
    inspect: async ({requestId}) => {
      reads++;
      if (failInspect) throw Error('read failed');
      return records.get(requestId);
    },
    publish: (id, inspection) => {
      const rec = records.get(id);
      rec.inspection = inspection;
      notices.push(structuredClone(rec));
      // Mirror luna-bridge: publish triggers changed() -> watch.observe(record) synchronously.
      watch.observe(rec);
    }
  });
  t.after(() => watch.clear());
  const tick = async ms => {
    now += ms;
    t.mock.timers.tick(ms);
    await flush();
  };

  // 1. starting -> running at the same timestamp relaxes cleanly from 5m to 10m.
  const relax = {requestId: 'relax', parentId: 'p', provider: 'gemini', status: 'starting', settled: false, startedAt: 0};
  records.set(relax.requestId, relax);
  watch.observe(relax);
  relax.status = 'running';
  watch.observe(relax);

  // 2. Pure reasoning getting a toolError before 5m tightens to 5m.
  const earlyErr = {requestId: 'early-err', parentId: 'p', provider: 'gemini', status: 'running', settled: false, startedAt: 0};
  records.set(earlyErr.requestId, earlyErr);
  watch.observe(earlyErr);

  // 3. Pure reasoning getting deniedTools between 5m and 10m wakes immediately.
  const midDeny = {requestId: 'mid-deny', parentId: 'p', provider: 'gemini', status: 'running', settled: false, startedAt: 0};
  records.set(midDeny.requestId, midDeny);
  watch.observe(midDeny);

  await tick(100000);
  earlyErr.toolErrors = [{tool: 'read_file', error: 'ENOENT'}];
  watch.observe(earlyErr);

  await tick(200000); // t = 300000
  assert.deepEqual(notices.map(n => n.requestId), ['early-err']);

  await tick(50000); // t = 350000
  midDeny.deniedTools = [{tool: 'write_file', target: '../x'}];
  watch.observe(midDeny);
  await tick(1); // t = 350001
  assert.equal(notices.at(-1).requestId, 'mid-deny');

  // 4. If inspect() throws on a Gemini record at 10m, synchronous observe() in publish must not loop at 1ms.
  failInspect = true;
  await tick(249999); // t = 600000 -> relax (10m) and early-err recheck (5m+5m) both fire and throw
  const relaxNotices = notices.filter(n => n.requestId === 'relax');
  assert.equal(relaxNotices.length, 1);
  assert.equal(relaxNotices[0].inspection.statusObserved, 'unresolved');
  const readsAt600 = reads;
  await tick(1000); // t = 601000 -> no spin loop!
  assert.equal(reads, readsAt600, 'failed inspect must not trigger a 1ms observe loop');
});

test('ACP title updates on running DeepSeek/Grok tools never delay their 5-minute quiet watch', async t => {
  const {createWorkActivity} = await import('../src/work-activity.mjs');
  t.mock.timers.enable({apis: ['setTimeout']});
  let now = 0;
  const notices = [],
    records = new Map();
  const watch = createWorkerWatch({
    now: () => now,
    quietMs: 300000,
    inspect: async ({requestId}) => records.get(requestId),
    publish: (id, inspection) => {
      const rec = records.get(id);
      rec.inspection = inspection;
      notices.push({requestId: id, checkedAt: inspection.checkedAt});
      watch.observe(rec);
    }
  });
  t.after(() => watch.clear());
  const tick = async ms => {
    now += ms;
    t.mock.timers.tick(ms);
    await flush();
  };

  for (const provider of ['deepseek', 'grok']) {
    const rec = {requestId: `${provider}-acp-title`, parentId: 'p', provider, status: 'running', settled: false, startedAt: 0};
    const act = createWorkActivity(rec, () => now);
    act.begin();
    act.tool('call-1', false, 'tool', 'Running command');
    rec.lastActivityAt = rec.activity.lastEventAt;
    records.set(rec.requestId, rec);
    watch.observe(rec);

    await tick(299999);
    assert.equal(notices.filter(n => n.requestId === rec.requestId).length, 0);
    // Title changes while the same tool is still in_progress (as DeepSeek/Grok ACP emit).
    act.tool('call-1', false, 'tool', 'Still running command (title changed)');
    rec.lastActivityAt = rec.activity.lastEventAt;
    watch.observe(rec);

    await tick(1);
    assert.equal(
      notices.filter(n => n.requestId === rec.requestId).length,
      1,
      `${provider} must still wake at 300,000ms after in-progress title change`
    );
    now = 0;
    watch.clear();
  }
});

test('quota survives activity and quiet checks, but a switch, stop or completion invalidates a pending delivery', async t => {
  const f = setup(t), row = f.add('timed', {provider: 'gemini', accountId: 'A', model: 'gemini-4-neon'});
  await f.tick(600000);
  const quiet = structuredClone(row);
  row.inspection = {kind: 'quota', noticeId: 'quota-event', checkedAt: Date.now(), until: Date.now() + 60000};
  const quota = structuredClone(row);
  f.watch.observe(row);
  row.lastActivityAt = 601000;
  f.watch.observe(row);
  await f.tick(800000);
  assert.equal(workerNoticeKey(row), 'quota-event');
  assert.notEqual(workerNoticeKey(row), workerNoticeKey(quiet));
  assert.equal(workerNoticeCurrent(quiet, row), false);
  assert.equal(workerNoticeCurrent(quota, row), true);
  assert.match(workerNoticeText([row]), /額度已用完/);
  const end = {...row, status: 'completed', settled: true};
  for (const live of [end, {...row, accountId: 'B'}, {...row, cancelRequested: true}, {...row, executionUnowned: true},
    {...row, model: 'antigravity:claude-opus-5-5'}, {...row, inspection: {...row.inspection, until: Date.now() - 1}}]) {
    const batch = [quota, end], results = ['stale', 'done'];
    const saved = {'quota-event': 'delivery-attempted', timed: 'delivery-attempted'};
    discardStaleWorkerNotices(batch, results, [live], saved);
    assert.deepEqual(batch, [end]);
    assert.deepEqual(results, ['done']);
    assert.deepEqual(saved, {timed: 'delivery-attempted'});
  }
});
