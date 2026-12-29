import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import path from 'node:path';
import {buildPhoneForTest} from './phone-build.mjs';
import {normalize, speechGap} from '../frontend/phone/dictation.mjs';

test('an unrecognized X-ASR window leaves a visible draft-only marker through conversion', () => {
  const source = readFileSync(new URL('../android/src/tw/k/harness/PhoneAsr.java', import.meta.url), 'utf8');
  assert.ok(source.includes('text.append("' + speechGap + '")'));
  assert.equal(normalize('前面' + speechGap + '不要删', true).text,'前面〔未辨識〕不要刪');
});

test('phone preserves Android names and converts entire bundled Simplified transcripts', () => {
  const original='余先生准許了，不要干擾他。范先生、里長、游標、皇后';
  assert.equal(normalize(original).text,original);
  assert.equal(normalize('以后再看， 里面的照片，几天后再看。',true).text,'以後再看，裡面的照片，幾天後再看。');
  assert.equal(normalize('手机听写， Open AI',true).text,'手機聽寫， Open AI');
  assert.equal(normalize('Deep Seek 與 K Harness').text,'DeepSeek 與 K Harness');
});
import {
  FORCE_UNKNOWN,
  MISSING_BRIDGE,
  NO_SETTING,
  activeRun,
  afterStart,
  coreNotice,
  createBridge,
  effortLabel,
  fileSize,
  findSetting,
  forceStopNotice,
  forceTarget,
  isListed,
  listProjectFiles,
  loadPending,
  modelChoices,
  modelName,
  coreLabel,
  PROVIDER_NAME,
  pickRoom,
  projectPlace,
  readProjectFile,
  readSnapshot,
  roomAfter,
  roomLock,
  roomPlace,
  roomSetting,
  rootConfirmed,
  runStatusText,
  settingForModel,
  settingLabel,
  settlePending,
  stopControl
} from '../frontend/phone/phone-model.mjs';

// The phone page's logic and the packed asset contract (PhoneShell serves exactly these three files).

test('without window.KPhone there is no bridge and no data', () => {
  assert.equal(createBridge({}), null);
  assert.equal(createBridge({KPhone: {}}), null);
  assert.match(MISSING_BRIDGE, /找不到 App 介面/);
});

test('bridge results separate a refusal from an unknown outcome', () => {
  const reply = value => createBridge({KPhone: {call: () => value}});
  assert.deepEqual(reply('{"ok":true,"data":{"id":"p1"}}').call('createProject', {name: 'a'}), {
    ok: true,
    data: {id: 'p1'}
  });
  assert.deepEqual(reply('{"ok":false,"error":"這個對話仍有工作執行中。"}').call('startRun'), {
    ok: false,
    unknown: false,
    error: '這個對話仍有工作執行中。'
  });
  assert.equal(reply('not json').call('startRun').unknown, true);
  assert.equal(reply('{"data":1}').call('startRun').unknown, true);
  assert.equal(reply(undefined).call('startRun').unknown, true);
  for (const method of ['createRoom', 'createProject']) {
    for (const data of [null, {}, {id: 1}, {id: '  '}])
      assert.equal(reply(JSON.stringify({ok: true, data})).call(method).unknown, true);
  }
  assert.equal(reply('{"ok":true,"data":{"id":"other"}}').call('deleteRoom', {roomId: 'r'}).unknown, true);
  const thrown = createBridge({
    KPhone: {
      call() {
        throw Error('gone');
      }
    }
  }).call('startRun');
  assert.equal(thrown.ok, false);
  assert.equal(thrown.unknown, true);
});

test('project receipts and batch deletion must match the exact selection', () => {
  const reply = data => createBridge({KPhone: {call: () => JSON.stringify({ok: true, data})}});
  for (const method of ['updateProject', 'moveProject', 'archiveProject', 'restoreProject', 'deleteProject', 'recoverProject']) {
    assert.equal(reply({id: 'p'}).call(method, {projectId: 'p'}).ok, true);
    assert.equal(reply({id: 'q'}).call(method, {projectId: 'p'}).unknown, true);
  }
  const pick = {roomIds: ['b', 'a'], confirmed: true};
  assert.equal(reply({roomIds: ['b', 'a']}).call('deleteRooms', pick).ok, true);
  for (const roomIds of [[], ['a', 'a'], [''], ['a', '']])
    assert.equal(reply({roomIds}).call('deleteRooms', {roomIds, confirmed: true}).unknown, true);
  for (const roomIds of [null, [], ['b'], ['a', 'b'], ['b', 'a', 'c'], ['b', 'b']])
    assert.equal(reply({roomIds}).call('deleteRooms', pick).unknown, true);
});

test('project positions exclude the archive, trash and the other pin group', () => {
  const {projects} = readSnapshot({projects: [{id:'a', pinned:1}, {id:'b', archived:1}, {id:'c', trashed:1},
    {id:'d'}, {id:'e', pinned:0}, {id:'f', archived:1, trashed:1}]});
  assert.deepEqual(projectPlace(projects, projects[4]), {position:2, total:2});
  assert.deepEqual(projectPlace(projects, projects[0]), {position:1, total:1});
  assert.equal(projects[5].archived && projects[5].trashed, true);
});

test('the bridge sends one JSON request string per call', () => {
  const seen = [];
  const bridge = createBridge({KPhone: {call: json => (seen.push(json), '{"ok":true,"data":{}}')}});
  bridge.call('stopRun', {roomId: 'r', runId: 'u'});
  assert.deepEqual(JSON.parse(seen[0]), {method: 'stopRun', params: {roomId: 'r', runId: 'u'}});
});

test('opens App permissions without accepting a URL or a provider credential', () => {
  const calls = [];
  const bridge = createBridge({KPhone: {call() {}, openPermissions: (...args) => calls.push(args)}});
  assert.equal(bridge.openPermissions(), true);
  assert.deepEqual(calls, [[]]);
  assert.equal(createBridge({KPhone: {call() {}}}).openPermissions(), false);
  assert.equal(createBridge({KPhone: {call() {}, openPermissions() {throw Error('closed')}}}).openPermissions(), false);
});

test('project files are read by project and name; a wrong or malformed reply is an error, not an empty project', () => {
  const seen = [];
  const reply = value => createBridge({KPhone: {call: json => (seen.push(JSON.parse(json)), JSON.stringify(value))}});
  const files = [{name: '筆記.md', bytes: 12}, {name: 'a.csv', bytes: 0}];
  assert.deepEqual(listProjectFiles(reply({ok: true, data: {files: [...files, null, {bytes: 1}]}}), 'p1'), {files});
  assert.deepEqual(seen.at(-1), {method: 'listProjectFiles', params: {projectId: 'p1'}});
  assert.deepEqual(listProjectFiles(reply({ok: true, data: {files: []}}), 'p1'), {files: []});
  assert.match(listProjectFiles(reply({ok: true, data: {}}), 'p1').error, /無法判讀/);
  assert.deepEqual(listProjectFiles(reply({ok: false, error: '找不到這個手機專案。'}), 'p1'), {error: '找不到這個手機專案。'});

  const file = {name: 'a.csv', bytes: 3, text: 'a,b'};
  assert.deepEqual(readProjectFile(reply({ok: true, data: file}), 'p1', 'a.csv'), {file});
  assert.deepEqual(seen.at(-1), {method: 'readProjectFile', params: {projectId: 'p1', name: 'a.csv'}});
  assert.match(readProjectFile(reply({ok: true, data: file}), 'p1', 'b.csv').error, /無法判讀/);
  assert.match(readProjectFile(reply({ok: true, data: {name: 'a.csv', bytes: 3}}), 'p1', 'a.csv').error, /無法判讀/);
  assert.deepEqual([0, 1023, 1024, 1536, 32768, undefined].map(fileSize), ['0 位元組', '1023 位元組', '1 KiB', '1.5 KiB', '32 KiB', '大小未知']);
});

test('import and export only ask Android for its picker, with the project they were opened for', () => {
  const seen = [];
  const bridge = createBridge({
    KPhone: {
      call() {},
      importProjectFile: (...args) => void seen.push(['import', ...args]),
      exportProjectFile: (...args) => void seen.push(['export', ...args])
    }
  });
  assert.equal(bridge.importProjectFile('p1'), true);
  assert.equal(bridge.exportProjectFile('p1', 'a.md'), true);
  assert.deepEqual(seen, [['import', 'p1'], ['export', 'p1', 'a.md']]);
  const old = createBridge({KPhone: {call() {}}});
  assert.equal(old.importProjectFile('p1'), false);
  assert.equal(old.exportProjectFile('p1', 'a.md'), false);
});

test('snapshot keeps backend order and drops rows it cannot place', () => {
  const snap = readSnapshot({
    projects: [{id: 'b', name: 'B'}, {id: 'a', name: 'A'}, null, {name: 'no id'}],
    rooms: [{id: 'r1', projectId: 'b', title: 'x'}, {id: 'r2'}],
    runs: [{id: 'u1', roomId: 'r1'}],
    cores: null
  });
  assert.deepEqual(
    snap.projects.map(p => p.id),
    ['b', 'a']
  );
  assert.deepEqual(
    snap.rooms.map(r => r.id),
    ['r1']
  );
  assert.deepEqual(snap.cores, {});
  assert.deepEqual(readSnapshot(undefined), {projects: [], rooms: [], runs: [], cores: {}});
});

test('the stop button belongs to the latest unfinished run of this room only', () => {
  const runs = [
    {id: '1', roomId: 'a', status: 'completed'},
    {id: '2', roomId: 'b', status: 'running'},
    {id: '3', roomId: 'a', status: 'stopping'}
  ];
  assert.equal(activeRun(runs, 'a').id, '3');
  assert.equal(activeRun(runs, 'b').id, '2');
  assert.equal(activeRun(runs, 'c'), null);
});

test('an unknown run the backend can still stop keeps the stop button; without canStop it does not hold the slot', () => {
  const live = {id: 'u', roomId: 'a', status: 'unknown', canStop: true, error: '等待手機原生核心回覆逾時。'};
  const lost = {id: 'v', roomId: 'b', status: 'unknown', canStop: false, error: 'App 程序曾中斷，原有工作結果待確認。'};
  assert.equal(activeRun([{id: '1', roomId: 'a', status: 'completed'}, live], 'a'), live);
  assert.deepEqual(stopControl(live), {disabled: false, label: '停止這項工作'});
  assert.match(runStatusText(live), /^狀態未知：等待手機原生核心回覆逾時。（原工作仍可停止）$/);
  assert.equal(activeRun([lost], 'b'), null);
  const closed = {...lost, kind:'message', awaitingTermux:false, error:'手機程序已結束，先前操作仍需核對。'};
  assert.equal(runStatusText(closed),'結果待確認。手機程序已結束，先前操作仍需核對。');
  assert.match(runStatusText({...closed,awaitingTermux:true}),/^狀態未知/);
  assert.equal(runStatusText(lost), '狀態未知：App 程序曾中斷，原有工作結果待確認。');
  assert.doesNotMatch(runStatusText({status: 'unknown', canStop: false}), /完成|已停止/);
});

test('the stop button follows canStop; a running run without it stays in place but disabled', () => {
  assert.deepEqual(stopControl({status: 'running', canStop: true}), {disabled: false, label: '停止這項工作'});
  assert.deepEqual(stopControl({status: 'stopping', canStop: false}), {disabled: true, label: '停止中'});
  assert.deepEqual(stopControl({status: 'running', canStop: false}), {disabled: true, label: '目前無法停止'});
  assert.deepEqual(stopControl({status: 'running'}), {disabled: true, label: '目前無法停止'});
  // running/stopping always hold the send slot, whatever canStop says.
  assert.equal(activeRun([{id: 'r', roomId: 'a', status: 'running'}], 'a').id, 'r');
  assert.equal(activeRun([{id: 's', roomId: 'a', status: 'stopping', canStop: false}], 'a').id, 's');
});

test('a forced end is offered only for this room run the backend marks canForceStop, and it holds the room', () => {
  const stuck = {
    id: 'f',
    roomId: 'a',
    status: 'unknown',
    canStop: false,
    canForceStop: true,
    error: '等待手機原生核心回覆逾時。'
  };
  const runs = [
    {id: '1', roomId: 'a', status: 'completed', canForceStop: false},
    {id: '2', roomId: 'b', status: 'unknown', canStop: false, canForceStop: true},
    stuck,
    {id: '3', roomId: 'c', status: 'stopping', canStop: false, canForceStop: 'true'}
  ];
  assert.equal(forceTarget(runs, 'a'), stuck);
  assert.equal(forceTarget(runs, 'a', 'f'), stuck);
  assert.equal(forceTarget(runs, 'a', '2'), null, 'a run of another room is never the target');
  assert.equal(forceTarget(runs, 'a', '1'), null);
  assert.equal(forceTarget(runs, 'c'), null, 'only a boolean true counts');
  assert.equal(forceTarget([{...stuck, canForceStop: false}], 'a', 'f'), null);
  // The app still owns the process: the send slot stays taken and the ordinary stop stays disabled.
  assert.equal(activeRun(runs, 'a'), stuck);
  assert.deepEqual(stopControl(stuck), {disabled: true, label: '目前無法停止'});
  assert.doesNotMatch(runStatusText(stuck), /已停止|完成/);
});

test('a forced process keeps the room occupied until the backend releases ownership', () => {
  const waiting = {id: 'f', roomId: 'a', status: 'unknown', owned: true, canStop: false, canForceStop: false};
  assert.equal(activeRun([waiting], 'a'), waiting);
  assert.equal(activeRun([waiting], 'b'), null);
  assert.deepEqual(stopControl(waiting), {disabled: true, label: '目前無法停止'});
  assert.equal(forceTarget([waiting], 'a'), null);
  assert.equal(activeRun([{...waiting, owned: false}], 'a'), null);
  assert.equal(activeRun([{...waiting, owned: 'true'}], 'a'), null);
});

test('a force-stop reply never reads as stopped; an unknown reply says nothing was resent', () => {
  assert.equal(forceStopNotice({ok: true, data: {runId: 'f'}}), '');
  assert.equal(
    forceStopNotice({ok: false, unknown: false, error: '這個程序目前不需要或無法強制結束。'}),
    '這個程序目前不需要或無法強制結束。'
  );
  assert.equal(forceStopNotice({ok: false, unknown: true, error: '手機 App 沒有回應這項要求。'}), FORCE_UNKNOWN);
  assert.match(FORCE_UNKNOWN, /未確認.*沒有自動重送/);
  assert.doesNotMatch(FORCE_UNKNOWN, /已停止|已結束|成功/);
});

test('an unknown send stays pending until its requestId is seen; a refusal clears it', () => {
  const sending = {r: {requestId: 'q1', kind: 'message', text: 'hi', state: 'sending'}};
  const unknown = afterStart(sending, 'r', {ok: false, unknown: true, error: 'x'});
  assert.equal(unknown.r.state, 'unconfirmed');
  assert.equal(unknown.r.requestId, 'q1');
  assert.deepEqual(afterStart(sending, 'r', {ok: false, unknown: false, error: 'x'}), {});
  assert.deepEqual(afterStart(sending, 'r', {ok: true, data: {runId: 'u'}}), {});
  assert.equal(settlePending(unknown, [{id: 'u', roomId: 'r'}]), unknown); // no requestId in the run: unchanged
  assert.deepEqual(settlePending(unknown, [{id: 'u', roomId: 'r', requestId: 'q1'}]), {});
});

test('a send that was in flight when the page went away comes back as unconfirmed', () => {
  const restored = loadPending(
    JSON.stringify({r: {requestId: 'q', kind: 'rootCheck', text: '', state: 'sending'}, bad: {kind: 1}})
  );
  assert.deepEqual(restored, {r: {requestId: 'q', kind: 'rootCheck', text: '', state: 'unconfirmed'}});
  assert.deepEqual(loadPending('{oops'), {});
  assert.deepEqual(loadPending(null), {});
});

test('each provider has its own catalog and an unknown Termux turn stays occupied after restart', () => {
  const cores = {gpt:{status:'unchecked'}, gemini:{status:'ready',models:['gemini-example']}};
  assert.deepEqual(readSnapshot({cores}).cores, cores);
  assert.deepEqual(PROVIDER_NAME, {gemini:'Gemini',gpt:'GPT',legacy:'舊版 Codex'});
  assert.equal(coreLabel(cores.gemini), '已讀取型號');
  assert.equal(coreLabel(cores.gpt), '尚未讀取型號');
  const pending = {id:'turn',roomId:'a',status:'unknown',awaitingTermux:true,owned:false,canStop:false};
  assert.equal(activeRun([pending], 'a'), pending);
  assert.deepEqual(stopControl(pending), {disabled:true,label:'目前無法停止'});
});

test('core and run wording does not claim success it has not seen', () => {
  assert.equal(coreNotice({status:'ready',detail:'已讀取模型目錄。'}), '已讀取模型目錄。');
  assert.equal(coreNotice({status: 'unavailable', detail: '找不到核心。'}), '找不到核心。');
  assert.equal(coreNotice({status: 'whatever'}), '尚未取得手機核心狀態。');
  assert.equal(runStatusText({kind: 'message', status: 'completed'}), '');
  assert.equal(
    runStatusText({kind: 'message', status: 'unknown', error: 'App 程序曾中斷。'}),
    '狀態未知：App 程序曾中斷。'
  );
  assert.equal(rootConfirmed({kind: 'rootCheck', status: 'completed', exitCode: 0, output: '0\n'}), true);
  assert.equal(rootConfirmed({kind: 'rootCheck', status: 'completed', exitCode: 1, output: '0'}), false);
  assert.equal(rootConfirmed({kind: 'rootCheck', status: 'completed', exitCode: 0, output: '2000'}), false);
  assert.equal(rootConfirmed({kind: 'rootCheck', status: 'unknown', exitCode: 0, output: '0'}), false);
});

test('the page reopens the remembered room or the newest one', () => {
  const rooms = [{id: 'a'}, {id: 'b'}];
  assert.equal(pickRoom(rooms, 'a'), 'a');
  assert.equal(pickRoom(rooms, 'gone'), 'b');
  assert.equal(pickRoom([], 'a'), null);
  // An archived room is never shown, even when it is the remembered one; with only archived rooms none is.
  assert.equal(pickRoom([{id: 'a', archived: true}, {id: 'b'}, {id: 'c', archived: true}], 'a'), 'b');
  assert.equal(pickRoom([{id: 'a', archived: true}], 'a'), null);
});

test('rooms read archived and pinned as 0/1, and an older app without the fields as neither', () => {
  const [on, off, old] = readSnapshot({
    rooms: [
      {id: 'a', projectId: 'p', archived: 1, pinned: 1, effort: 'high'},
      {id: 'b', projectId: 'p', archived: 0, pinned: 0, effort: ''},
      {id: 'c', projectId: 'p'}
    ]
  }).rooms;
  assert.deepEqual([on.archived, on.pinned, on.effort], [true, true, 'high']);
  assert.deepEqual([off.archived, off.pinned, off.effort], [false, false, '']);
  assert.deepEqual([old.archived, old.pinned, old.effort], [false, false, '']);
});

const ordered = readSnapshot({
  rooms: [
    {id: 'p1', projectId: 'p', pinned: 1},
    {id: 'q1', projectId: 'q'},
    {id: 'a', projectId: 'p'},
    {id: 'b', projectId: 'p'},
    {id: 'c', projectId: 'p'},
    {id: 'z', projectId: 'p', archived: 1}
  ]
}).rooms;

test('a position counts only listed rooms of the same project and pin state', () => {
  assert.deepEqual(roomPlace(ordered, 'b'), {position: 2, total: 3});
  assert.deepEqual(roomPlace(ordered, 'p1'), {position: 1, total: 1});
  assert.deepEqual(roomPlace(ordered, 'q1'), {position: 1, total: 1});
  assert.deepEqual(roomPlace(ordered, 'gone'), {position: 0, total: 0});
});

test('leaving a room shows its neighbour in the project, then any other room, then none', () => {
  assert.equal(roomAfter(ordered, 'a'), 'b');
  assert.equal(roomAfter(ordered, 'c'), 'b', 'the archived room after it is not offered');
  assert.equal(roomAfter(ordered, 'q1'), 'c');
  assert.equal(roomAfter([ordered[1], ordered[5]], 'q1'), null, 'the last listed room may go');
});

test('a room with running, unknown-but-held or unconfirmed work is locked; settled work is not', () => {
  const run = extra => [{id: 'u', roomId: 'a', ...extra}];
  assert.equal(roomLock([], {}, 'a'), '');
  assert.equal(roomLock(run({status: 'running'}), {}, 'a'), '工作仍在進行');
  assert.equal(roomLock(run({status: 'stopping'}), {}, 'a'), '工作仍在進行');
  assert.equal(roomLock(run({status: 'unknown', awaitingTermux: true}), {}, 'a'), '原工作的結果未確認');
  assert.equal(roomLock(run({status: 'unknown', owned: true}), {}, 'a'), '原工作的結果未確認');
  assert.equal(roomLock(run({status: 'completed'}), {a: {requestId: 'q'}}, 'a'), '有一則訊息的送出結果未確認');
  assert.equal(roomLock(run({status: 'unknown', canStop: false}), {}, 'a'), '');
  assert.equal(roomLock(run({status: 'running'}), {a: {}}, 'b'), '', 'another room is not affected');
});

const gemini = {
  status: 'ready',
  models: ['gemini-4-neon-high', 'gemini-4-neon-low', 'gemini-4-neon-xhigh', 'gemini-4-carbon-medium', 'gemini-3-8-flash', 'gemini-4-neon-high']
};
const gpt = {
  status: 'ready',
  models: ['gpt-6.1-terra', 'gpt-6.1-codex-max', 'gpt-old'],
  efforts: {'gpt-6.1-terra': ['low', 'medium', 'high', 'xhigh', 'max'], 'gpt-6.1-codex-max': ['high', 'low'], other: ['high']}
};
const levels = (choices, base) => choices.find(row => row.base === base).levels.map(item => item.level);

test('Gemini: one row per model, only the efforts the phone returned, and always the full native ID', () => {
  const choices = modelChoices('gemini', gemini);
  assert.deepEqual(choices.map(row => row.base), ['gemini-4-neon', 'gemini-4-carbon', 'gemini-3-8-flash']);
  assert.deepEqual(levels(choices, 'gemini-4-neon'), ['low', 'high', 'xhigh']);
  assert.deepEqual(levels(choices, 'gemini-4-carbon'), ['medium']);
  assert.deepEqual(levels(choices, 'gemini-3-8-flash'), ['']);
  for (const row of choices)
    for (const {setting} of row.levels) {
      assert.equal(gemini.models.includes(setting.model), true);
      assert.equal(setting.effort, '');
    }
  assert.equal(findSetting(choices, 'gemini-4-carbon', 'high'), null, 'no combination is made up');
  // Another model keeps the effort when it has it, else shows the one its catalog lists first.
  const low = {model: 'gemini-4-neon-low', effort: ''};
  assert.deepEqual(settingForModel('gemini', choices, 'gemini-4-carbon', low), {model: 'gemini-4-carbon-medium', effort: ''});
  assert.deepEqual(settingForModel('gemini', choices, 'gemini-4-neon', low), low);
  assert.deepEqual(settingForModel('gemini', choices, 'gemini-4-neon', NO_SETTING), {model: 'gemini-4-neon-high', effort: ''});
  assert.deepEqual(settingForModel('gemini', choices, '', low), NO_SETTING);
});

test('GPT: the effort is separate, empty means the model default, and a model ID is never split', () => {
  const choices = modelChoices('gpt', gpt);
  assert.deepEqual(choices.map(row => row.base), gpt.models);
  assert.deepEqual(levels(choices, 'gpt-6.1-terra'), ['', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(levels(choices, 'gpt-6.1-codex-max'), ['', 'low', 'high']);
  assert.deepEqual(levels(choices, 'gpt-old'), [''], 'no effort list: only the default');
  assert.deepEqual(modelChoices('gpt', {status: 'ready', models: ['gpt-old']})[0].levels.length, 1);
  const max = {model: 'gpt-6.1-terra', effort: 'max'};
  assert.deepEqual(findSetting(choices, 'gpt-6.1-terra', 'max'), max);
  assert.deepEqual(settingForModel('gpt', choices, 'gpt-6.1-codex-max', max), {model: 'gpt-6.1-codex-max', effort: ''});
  assert.deepEqual(settingForModel('gpt', choices, 'gpt-6.1-codex-max', {...max, effort: 'high'}), {model: 'gpt-6.1-codex-max', effort: 'high'});
});

test('nothing is offered before the catalog is read, and a saved setting keeps its own name', () => {
  for (const core of [undefined, {status: 'unchecked'}, {status: 'checking', models: ['gpt-old']}, {status: 'unavailable', models: null}])
    assert.deepEqual(modelChoices('gpt', core), []);
  const saved = {model: 'gemini-3-pro-high', effort: ''};
  assert.equal(isListed('gemini', modelChoices('gemini', gemini), saved), false);
  assert.equal(isListed('gemini', modelChoices('gemini', gemini), {model: 'gemini-4-neon-low', effort: ''}), true);
  assert.equal(isListed('gpt', modelChoices('gpt', gpt), {model: 'gpt-6.1-terra', effort: 'ultra'}), false);
  assert.equal(isListed('gpt', modelChoices('gpt', gpt), NO_SETTING), false);
  assert.equal(settingLabel('gemini', saved), 'Gemini 3 Pro · 高');
  assert.equal(settingLabel('gpt', {model: 'gpt-6.1-terra', effort: 'xhigh'}), 'GPT-6.1 Terra · 極高');
  assert.equal(settingLabel('gpt', {model: 'gpt-6.1-terra', effort: ''}), 'GPT-6.1 Terra · 模型預設');
  assert.equal(settingLabel('gpt', NO_SETTING), '');
  assert.equal(modelName('gemini-3-8-flash'), 'Gemini 3.8 Flash');
  assert.deepEqual(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map(effortLabel), ['無', '最低', '低', '中', '高', '極高', '最高']);
  assert.equal(effortLabel('brand-new'), 'brand-new', 'an effort without a translation is shown as it is');
  assert.equal(effortLabel('persistent'), '持續推理（Persistent）');
});

test('a room sends the model and effort it saved; Gemini never sends a separate effort', () => {
  assert.deepEqual(roomSetting({provider: 'gpt', model: 'gpt-old', effort: 'low'}), {model: 'gpt-old', effort: 'low'});
  assert.deepEqual(roomSetting({provider: 'gemini', model: 'gemini-4-neon-high', effort: 'low'}), {model: 'gemini-4-neon-high', effort: ''});
  assert.deepEqual(roomSetting({provider: 'gpt', model: null}), NO_SETTING);
  const kept = {r: {requestId: 'q', kind: 'message', text: 'hi', model: 'gpt-old', effort: 'low', state: 'sending'}};
  assert.deepEqual(loadPending(JSON.stringify(kept)).r, {...kept.r, state: 'unconfirmed'});
});

test('the packed page is exactly index.html, phone.js and phone.css with no inline or dynamic script', () => {
  const dir = buildPhoneForTest();
  assert.deepEqual(readdirSync(dir).sort(), ['index.html', 'phone.css', 'phone.js']);
  const html = readFileSync(path.join(dir, 'index.html'), 'utf8');
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 1);
  assert.match(scripts[0][1], /src="\/phone\.js"/);
  assert.equal(scripts[0][2].trim(), '');
  const references = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map(m => m[1]).sort();
  assert.deepEqual(references, ['/phone.css', '/phone.js']);
  const js = readFileSync(path.join(dir, 'phone.js'), 'utf8');
  assert.doesNotMatch(js, /RTCPeerConnection|GPT 訂閱聽寫|thread\/realtime/);
  assert.doesNotMatch(js, /\bimport\s*\(/);
  assert.doesNotMatch(js, /\bnew Function\s*\(|\beval\s*\(/);
  assert.doesNotMatch(readFileSync(path.join(dir, 'phone.css'), 'utf8'), /url\(|@import/);
});
