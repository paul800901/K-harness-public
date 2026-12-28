import test, {afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {WebSocket} from 'ws';
import {once} from 'node:events';
import {syncBuiltinESMExports} from 'node:module';
import {createChromeExtensionContext} from '../src/chrome-extension-context.mjs';

test('extension bridge requires exact extension origin and never silently changes mode', async () => {
  const extensionId = 'abcdefghijklmnopabcdefghijklmnop';
  let socket,
    connectUrl,
    detached = false;
  const context = {};
  const result = await createChromeExtensionContext({
    mode: 'incognito',
    extensionId,
    protocolFactory: () => ({ready: async () => {}, handleExtensionEvent() {}}),
    openConnectPage: async url => {
      connectUrl = new URL(url);
      const endpoint = connectUrl.searchParams.get('mcpRelayUrl');
      const rejected = new WebSocket(endpoint, {origin: 'https://untrusted.example'});
      const [error] = await once(rejected, 'error');
      assert.match(error.message, /403/);
      socket = new WebSocket(endpoint, {origin: `chrome-extension://${extensionId}`});
      await once(socket, 'open');
    },
    connectBrowser: async (endpoint, options) => {
      assert.match(endpoint, /^ws:\/\/127\.0\.0\.1:\d+\/cdp\/[a-f0-9]{64}$/);
      assert.match(options.headers.Authorization, /^Bearer [a-f0-9]{64}$/);
      return {
        on() {},
        contexts: () => [context],
        close: async () => {
          detached = true;
        }
      };
    }
  });
  assert.equal(connectUrl.searchParams.get('mode'), 'incognito');
  assert.equal(connectUrl.searchParams.get('newTab'), 'true');
  assert.equal(result, context);
  await result.close();
  assert(detached);
});

test('extension commands continue without a human-activity pause or resume message', async () => {
  const extensionId = 'b'.repeat(32);
  let send,
    received = 0;
  const context = await createChromeExtensionContext({
    mode: 'regular',
    extensionId,
    protocolFactory: command => {
      send = command;
      return {ready: async () => {}, handleExtensionEvent() {}};
    },
    openConnectPage: async url => {
      const socket = new WebSocket(new URL(url).searchParams.get('mcpRelayUrl'), {
        origin: `chrome-extension://${extensionId}`
      });
      socket.on('message', data => {
        received++;
        const {id} = JSON.parse(data);
        socket.send(JSON.stringify({id, result: {ok: true}}));
      });
      await once(socket, 'open');
    },
    connectBrowser: async () => ({on() {}, contexts: () => [{}], close: async () => {}})
  });
  try {
    for (let i = 0; i < 3; i++) assert.deepEqual(await send('fake.command', {}), {ok: true});
    assert.equal(received, 3);
  } finally {
    await context.close();
  }
});

test('extension bridge invalid mode and missing permission timeout fail closed', async () => {
  await assert.rejects(createChromeExtensionContext({mode: 'automatic'}), /explicitly/);
  await assert.rejects(
    createChromeExtensionContext({
      mode: 'regular',
      extensionId: 'a'.repeat(32),
      timeoutMs: 30,
      protocolFactory: () => ({ready: async () => {}}),
      openConnectPage: async () => {}
    }),
    /逾時/
  );
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {promise, resolve, reject};
}

async function waitFor(predicate, message) {
  const end = Date.now() + 1500;
  while (Date.now() < end) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail(message);
}

test('Runtime.enable waits for its session frame tree response without blocking another session', async () => {
  const extensionId = 'c'.repeat(32),
    forwarded = [],
    responses = new Map(),
    frameTree = deferred();
  let extensionSocket, cdpSocket;
  const context = await createChromeExtensionContext({
    mode: 'regular',
    extensionId,
    protocolFactory: () => ({
      ready: async () => {},
      handleExtensionEvent() {},
      connectOverCDP() {},
      async handleCDPCommand() {
        return undefined;
      },
      async forwardToExtension(method, params, sessionId) {
        forwarded.push({method, sessionId});
        if (method === 'Page.getFrameTree') return frameTree.promise;
        return {};
      }
    }),
    openConnectPage: async url => {
      extensionSocket = new WebSocket(new URL(url).searchParams.get('mcpRelayUrl'), {
        origin: `chrome-extension://${extensionId}`
      });
      await once(extensionSocket, 'open');
    },
    connectBrowser: async (endpoint, options) => {
      cdpSocket = new WebSocket(endpoint, {headers: options.headers});
      cdpSocket.on('message', data => {
        const message = JSON.parse(data.toString());
        responses.set(message.id, message);
      });
      await once(cdpSocket, 'open');
      return {
        on() {},
        contexts: () => [{}],
        close: async () => {
          cdpSocket.close();
        }
      };
    }
  });
  try {
    cdpSocket.send(JSON.stringify({id: 1, method: 'Page.getFrameTree', params: {}, sessionId: 'session-a'}));
    await waitFor(
      () => forwarded.some(item => item.method === 'Page.getFrameTree' && item.sessionId === 'session-a'),
      'Page.getFrameTree was not forwarded'
    );
    cdpSocket.send(JSON.stringify({id: 2, method: 'Runtime.enable', params: {}, sessionId: 'session-a'}));
    cdpSocket.send(JSON.stringify({id: 3, method: 'Runtime.enable', params: {}, sessionId: 'session-b'}));

    await waitFor(
      () => forwarded.some(item => item.method === 'Runtime.enable' && item.sessionId === 'session-b'),
      'Runtime.enable for the independent session was blocked'
    );
    assert.equal(
      forwarded.some(item => item.method === 'Runtime.enable' && item.sessionId === 'session-a'),
      false,
      'same-session Runtime.enable must wait for Page.getFrameTree'
    );
    await waitFor(() => responses.has(3), 'independent session did not receive its response');
    assert.equal(responses.get(3).sessionId, 'session-b');

    frameTree.resolve({frameTree: {frame: {id: 'main', url: 'about:blank'}}});
    await waitFor(
      () => responses.has(1) && responses.has(2),
      'frame tree and delayed Runtime.enable responses did not arrive'
    );
    assert.equal(responses.get(1).sessionId, 'session-a');
    assert.equal(responses.get(2).sessionId, 'session-a');
    assert.deepEqual(
      forwarded.map(({method, sessionId}) => [method, sessionId]),
      [
        ['Page.getFrameTree', 'session-a'],
        ['Runtime.enable', 'session-b'],
        ['Runtime.enable', 'session-a']
      ]
    );
  } finally {
    await context.close();
    extensionSocket?.close();
  }
});

test('status connection error rejects createChromeExtensionContext immediately without waiting for timeout', async () => {
  const extensionId = 'd'.repeat(32);
  const start = Date.now();
  await assert.rejects(
    createChromeExtensionContext({
      mode: 'regular',
      extensionId,
      timeoutMs: 60000,
      protocolFactory: () => ({ready: async () => {}}),
      openConnectPage: async url => {
        const connectUrl = new URL(url);
        const relayUrl = new URL(connectUrl.searchParams.get('mcpRelayUrl'));
        const statusUrl = new URL(relayUrl);
        statusUrl.pathname = statusUrl.pathname.replace('/extension/', '/status/');
        const socket = new WebSocket(statusUrl.href, {origin: `chrome-extension://${extensionId}`});
        await once(socket, 'open');
        socket.send(JSON.stringify({error: '擴充背景程式分頁建立失敗'}));
      }
    }),
    /K 瀏覽器助手回報連線失敗：擴充背景程式分頁建立失敗/
  );
  assert.ok(Date.now() - start < 5000, 'must not wait for 60s timeout');
});

test('status stage is included in timeout message', async () => {
  const extensionId = 'e'.repeat(32);
  await assert.rejects(
    createChromeExtensionContext({
      mode: 'regular',
      extensionId,
      timeoutMs: 50,
      protocolFactory: () => ({ready: async () => {}}),
      openConnectPage: async url => {
        const connectUrl = new URL(url);
        const relayUrl = new URL(connectUrl.searchParams.get('mcpRelayUrl'));
        const statusUrl = new URL(relayUrl);
        statusUrl.pathname = statusUrl.pathname.replace('/extension/', '/status/');
        const socket = new WebSocket(statusUrl.href, {origin: `chrome-extension://${extensionId}`});
        await once(socket, 'open');
        socket.send(JSON.stringify({stage: '等待擴充背景程式驗證連線要求'}));
      }
    }),
    error => {
      assert.match(error.message, /逾時/);
      assert.match(error.message, /最後停在：等待擴充背景程式驗證連線要求/);
      return true;
    }
  );
});

test('timeout without status reports indicates no progress reported', async () => {
  const extensionId = 'f'.repeat(32);
  await assert.rejects(
    createChromeExtensionContext({
      mode: 'regular',
      extensionId,
      timeoutMs: 50,
      protocolFactory: () => ({ready: async () => {}}),
      openConnectPage: async () => {}
    }),
    error => {
      assert.match(error.message, /逾時/);
      assert.match(error.message, /沒有回報任何進度/);
      return true;
    }
  );
});

test('status connection requires matching origin and only allows a single connection', {timeout: 10000}, async t => {
  // Finish all three real handshakes before expiring the bridge, even on a busy test host.
  t.mock.timers.enable({apis: ['setTimeout']});
  const extensionId = 'g'.repeat(32);
  let badOriginWs, statusWs, secondWs;
  try {
    await assert.rejects(
      createChromeExtensionContext({
        mode: 'regular',
        extensionId,
        timeoutMs: 80,
        protocolFactory: () => ({ready: async () => {}}),
        openConnectPage: async url => {
          const connectUrl = new URL(url);
          const relayUrl = new URL(connectUrl.searchParams.get('mcpRelayUrl'));
          const statusUrl = new URL(relayUrl);
          statusUrl.pathname = statusUrl.pathname.replace('/extension/', '/status/');

          badOriginWs = new WebSocket(statusUrl.href, {origin: 'https://untrusted.example'});
          await assert.rejects(once(badOriginWs, 'open'), /403/);

          statusWs = new WebSocket(statusUrl.href, {origin: `chrome-extension://${extensionId}`});
          await once(statusWs, 'open');

          secondWs = new WebSocket(statusUrl.href, {origin: `chrome-extension://${extensionId}`});
          await assert.rejects(once(secondWs, 'open'), /403/);
          t.mock.timers.tick(80);
        }
      }),
      /逾時/
    );
  } finally {
    for (const ws of [badOriginWs, statusWs, secondWs]) {
      if (ws?.readyState === WebSocket.OPEN) ws.terminate();
    }
  }
});

test('a failing or closed status channel neither crashes K nor disconnects the bridge', async () => {
  const extensionId = 'h'.repeat(32);
  let send, statusWs, extensionWs;
  const context = await createChromeExtensionContext({
    mode: 'regular',
    extensionId,
    protocolFactory: command => {
      send = command;
      return {ready: async () => {}, handleExtensionEvent() {}};
    },
    openConnectPage: async url => {
      const relayUrl = new URL(new URL(url).searchParams.get('mcpRelayUrl'));
      const statusUrl = new URL(relayUrl);
      statusUrl.pathname = statusUrl.pathname.replace('/extension/', '/status/');
      statusWs = new WebSocket(statusUrl.href, {origin: `chrome-extension://${extensionId}`});
      await once(statusWs, 'open');
      extensionWs = new WebSocket(relayUrl.href, {origin: `chrome-extension://${extensionId}`});
      extensionWs.on('message', data => {
        const {id} = JSON.parse(data);
        extensionWs.send(JSON.stringify({id, result: {ok: true}}));
      });
      await once(extensionWs, 'open');
    },
    connectBrowser: async () => ({on() {}, contexts: () => [{}], close: async () => {}})
  });
  try {
    // An invalid UTF-8 text frame makes the server-side socket emit 'error'.
    statusWs.on('error', () => {});
    statusWs.send(Buffer.from([0xff, 0xfe]), {binary: false});
    await once(statusWs, 'close');
    assert.deepEqual(await send('after.status.failure', {}), {ok: true});
  } finally {
    await context.close();
  }
});

test('an extension hang-up while the CDP bridge connects reports its close reason', async () => {
  const extensionId = 'j'.repeat(32);
  let extensionWs;
  await assert.rejects(
    createChromeExtensionContext({
      mode: 'regular',
      extensionId,
      protocolFactory: () => ({ready: async () => {}, handleExtensionEvent() {}, connectOverCDP() {}}),
      openConnectPage: async url => {
        extensionWs = new WebSocket(new URL(url).searchParams.get('mcpRelayUrl'), {
          origin: `chrome-extension://${extensionId}`
        });
        await once(extensionWs, 'open');
      },
      // As with Playwright: the CDP socket is open, the extension hangs up, K
      // tears the CDP socket down, and only then does the connect call fail.
      connectBrowser: async (endpoint, options) => {
        const cdpWs = new WebSocket(endpoint, {headers: options.headers});
        await once(cdpWs, 'open');
        extensionWs.close(1000, 'All controlled tabs detached');
        await once(cdpWs, 'close');
        throw Error(`browserType.connectOverCDP: Target page, context or browser has been closed ${endpoint}`);
      }
    }),
    error => {
      assert.equal(error.message, 'K browser extension disconnected: All controlled tabs detached.');
      return true;
    }
  );
});

test('extension closing with reason includes reason in pending command errors', async () => {
  const extensionId = 'i'.repeat(32);
  let send, extensionWs;
  const context = await createChromeExtensionContext({
    mode: 'regular',
    extensionId,
    protocolFactory: command => {
      send = command;
      return {ready: async () => {}, handleExtensionEvent() {}};
    },
    openConnectPage: async url => {
      extensionWs = new WebSocket(new URL(url).searchParams.get('mcpRelayUrl'), {
        origin: `chrome-extension://${extensionId}`
      });
      await once(extensionWs, 'open');
    },
    connectBrowser: async () => ({on() {}, contexts: () => [{}], close: async () => {}})
  });

  const pendingPromise = send('some.pending.command', {});
  extensionWs.close(1000, 'Tab was manually closed by user');
  await assert.rejects(pendingPromise, error => {
    assert.match(error.message, /Tab was manually closed by user/);
    assert.match(error.message, /K browser extension disconnected: Tab was manually closed by user\./);
    return true;
  });
  await context.close();
});

// A connection a failed test leaves behind would keep the whole file running.
const assistants = [];
afterEach(() => assistants.splice(0).forEach(socket => socket.terminate()));

// Chrome behind the assistant, as far as K can tell: tab 1 is the one K asked for, the tests add the rest.
// `taken` names tabs another connection works in, `dialogs` the questions each page asks before it goes.
async function chromeWithK({
  onClosed,
  onKPage,
  onKPageRequest,
  onRemove,
  leftTabs,
  openers = {},
  taken = [],
  dialogs = {},
  answersRemove = true,
  rejectKPage = false,
  holdKPageReply = false,
  deferHangUp = false,
  detachFails = false
} = {}) {
  const extensionId = 'k'.repeat(32),
    done = [],
    told = [],
    pages = [],
    controlled = new Set(),
    replies = new Map(),
    asked = new Map();
  let assistant,
    ai,
    lastTab = 100,
    lastId = 0;
  const event = (method, ...params) => assistant.send(JSON.stringify({method, params}));
  const commands = {
    async 'chrome.tabs.create'([{url}]) {
      const id = ++lastTab;
      if (/^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{32}$/.test(url)) {
        onKPageRequest?.(url);
        if (rejectKPage) {
          done.push('K page refused');
          throw Error('K page refused');
        }
        if (holdKPageReply) return new Promise(() => {});
        const held = await fetch(`${url}/open`);
        done.push('K page');
        onKPage?.();
        void held
          .text()
          .catch(() => {})
          .then(() => done.push('K page gone'));
      }
      return {id, url};
    },
    async 'chrome.tabs.remove'([id]) {
      onRemove?.(id);
      if (!answersRemove) return new Promise(() => {});
      for (const type of dialogs[id] ?? []) await ask(id, type);
      done.push(id);
      if (!controlled.delete(id)) return;
      event('chrome.debugger.onDetach', {tabId: id}, 'target_closed');
      if (!controlled.size) {
        if (deferHangUp) setTimeout(() => assistant.close(1000, 'All controlled tabs detached'), 50).unref();
        else assistant.close(1000, 'All controlled tabs detached');
      }
    },
    async 'chrome.debugger.attach'([{tabId}]) {
      if (taken.includes(tabId)) throw Error('Tab is already controlled');
      await new Promise(resolve => setTimeout(resolve, 10));
      controlled.add(tabId);
    },
    async 'chrome.debugger.sendCommand'([{tabId}, method, params]) {
      if (method === 'Target.getTargetInfo') {
        const openerId = openers[tabId] && `target-${openers[tabId]}`;
        return {targetInfo: {targetId: `target-${tabId}`, openerId}};
      }
      // A page that hangs answers nothing.
      if (method === 'Page.enable') return new Promise(() => {});
      if (method === 'Page.handleJavaScriptDialog') asked.get(tabId)(params);
    }
  };
  // The page of a tab opens a dialog; resolves to the answer.
  const ask = (tabId, type) =>
    new Promise(resolve => {
      asked.set(tabId, ({accept}) => {
        done.push(`${type} ${accept ? 'accepted' : 'dismissed'}`);
        resolve();
      });
      event('chrome.debugger.onEvent', {tabId}, 'Page.javascriptDialogOpening', {type});
    });
  const context = await createChromeExtensionContext({
    mode: 'regular',
    extensionId,
    onClosed,
    leftTabs,
    openConnectPage: async url => {
      assistant = new WebSocket(new URL(url).searchParams.get('mcpRelayUrl'), {
        origin: `chrome-extension://${extensionId}`
      });
      assistants.push(assistant);
      assistant.on('message', async data => {
        const {id, method, params} = JSON.parse(data);
        const reply = await Promise.resolve(commands[method]?.(params)).then(
          (result = {}) => ({id, result}),
          error => ({id, error: error.message})
        );
        if (assistant.readyState === WebSocket.OPEN) assistant.send(JSON.stringify(reply));
      });
      await once(assistant, 'open');
      event('chrome.tabs.onCreated', {id: 1, groupId: -1, url: 'about:blank'});
      event('extension.initialized');
    },
    connectBrowser: async (endpoint, {headers}) => {
      ai = new WebSocket(endpoint, {headers});
      ai.on('message', data => {
        const {id, result, method, params} = JSON.parse(data);
        if (method) told.push({method, params});
        replies.get(id)?.(result);
      });
      await once(ai, 'open');
      const close = async () => {
        ai.close();
        if (detachFails) throw Error('the browser is gone');
      };
      return {on() {}, contexts: () => [{pages: () => pages}], close};
    }
  });
  // What Playwright sends for the AI, for example to open or close a tab.
  const command = (method, params) =>
    new Promise(resolve => {
      replies.set(++lastId, resolve);
      ai.send(JSON.stringify({id: lastId, method, params}));
    });
  await command('Target.setAutoAttach', {});
  return {
    context,
    done,
    told,
    pages,
    event,
    ask,
    command,
    page: (url, empty = true) => pages.push({url: () => url, evaluate: async () => empty}),
    hangUp: () => assistant.close(1000, 'All controlled tabs detached'),
    die: () => assistant.terminate()
  };
}

const tabRef = id => ({id, targetId: `target-${id}`});

test('a popup belongs to the page that opened it, not the foreground tab named by Chrome', async () => {
  const chrome = await chromeWithK({openers: {2: 1, 3: 5}});
  chrome.event('chrome.tabs.onCreated', {id: 5, groupId: 7, url: 'https://owner.invalid/'});
  chrome.event('chrome.tabs.onCreated', {id: 2, openerTabId: 5, groupId: 7, url: ''});
  chrome.event('chrome.tabs.onCreated', {id: 3, openerTabId: 1, groupId: 7, url: ''});
  await waitFor(() => chrome.told.some(({params}) => params.targetInfo?.targetId === 'target-3'), 'popup unknown');
  await chrome.context.close();
  await waitFor(() => chrome.done.includes('K page gone'), 'K left its own page open');
  assert.deepEqual(chrome.done, ['K page', 1, 2, 'K page gone']);
});

test('popups in their own window with a pending URL still need a matching CDP opener', async () => {
  const chrome = await chromeWithK({openers: {2: 1, 3: 5, 4: 1}});
  for (const id of [2, 3, 4]) {
    chrome.event('chrome.tabs.onCreated', {
      id,
      groupId: -1,
      openerTabId: 1,
      url: '',
      pendingUrl: id === 4 ? 'chrome://newtab/' : 'https://example.invalid/popup'
    });
  }
  await waitFor(() => chrome.told.some(({params}) => params.targetInfo?.targetId === 'target-4'), 'missing target');
  await chrome.context.close();
  await waitFor(() => chrome.done.includes('K page gone'), 'K left its own page open');
  assert.deepEqual(chrome.done, ['K page', 1, 2, 'K page gone']);
});

test('a stop while K holds the window prevents both taking over and removing pages', async () => {
  const stop = new AbortController();
  const chrome = await chromeWithK({leftTabs: [tabRef(41)], onKPage: () => stop.abort()});
  const left = await chrome.context.close({stopSignal: stop.signal});
  await waitFor(() => chrome.done.includes('K page gone'), 'K left its own page open');
  assert.deepEqual(chrome.done, ['K page', 'K page gone']);
  assert.deepEqual(left, [tabRef(41), tabRef(1)]);
});

test('a stopped cleanup or a rejected auxiliary page does not wait for an unopened page', async () => {
  for (const scenario of ['already stopped', 'page rejected']) {
    const chrome = await chromeWithK({rejectKPage: scenario === 'page rejected'});
    const options = scenario === 'already stopped' ? {stopSignal: AbortSignal.abort()} : {};
    const closing = chrome.context.close(options);
    let timer;
    try {
      const quick = await Promise.race([
        closing.then(() => true),
        new Promise(resolve => (timer = setTimeout(() => resolve(false), 2000)).unref())
      ]);
      assert.equal(quick, true, scenario);
    } finally { clearTimeout(timer); }
    if (scenario === 'page rejected') assert.ok(chrome.done.includes('K page refused'));
    else assert.ok(!chrome.done.includes('K page'));
  }
});

test('a sent auxiliary-page request with no reply remains available for a late open', {timeout: 10000}, async () => {
  const pageRequested = Promise.withResolvers(), disconnected = Promise.withResolvers();
  const chrome = await chromeWithK({
    holdKPageReply: true,
    onKPageRequest: pageRequested.resolve,
    onClosed: disconnected.resolve
  });
  const closing = chrome.context.close();
  const url = await pageRequested.promise;
  chrome.die();
  await disconnected.promise;
  const held = await fetch(`${url}/open`);
  await closing;
  await held.text().catch(() => {});
});

test('only a close that may remove tabs marks the profile as closing', async () => {
  for (const options of [{leaveTabs: true}, {leaveTabs: true, discardBlank: true}, {}]) {
    let outcome;
    const chrome = await chromeWithK({onClosed: result => (outcome = result)});
    chrome.page('https://example.invalid/');
    await chrome.context.close(options);
    assert.deepEqual(outcome, {mayCloseWindow: !options.leaveTabs});
  }
});

test('a previous tab removal does not turn a later keep into a window close', async () => {
  let outcome;
  const chrome = await chromeWithK({onClosed: result => (outcome = result)});
  const {targetId} = await chrome.command('Target.createTarget', {url: 'https://example.invalid/'});
  assert.deepEqual(await chrome.command('Target.closeTarget', {targetId}), {success: true});
  await chrome.context.close({leaveTabs: true});
  assert.deepEqual(outcome, {mayCloseWindow: false});
});

test('a sent removal whose connection drops can still close the window', {timeout: 10000}, async () => {
  const removed = Promise.withResolvers(), disconnected = Promise.withResolvers();
  const chrome = await chromeWithK({
    answersRemove: false,
    onRemove: removed.resolve,
    onClosed: disconnected.resolve
  });
  const closing = chrome.context.close();
  await removed.promise;
  chrome.die();
  assert.deepEqual(await disconnected.promise, {mayCloseWindow: true});
  await closing;
});

test('closing the last own tab still marks a later connection hang-up as a possible window close', {timeout: 10000}, async () => {
  const disconnected = Promise.withResolvers();
  const chrome = await chromeWithK({deferHangUp: true, onClosed: disconnected.resolve});
  assert.deepEqual(await chrome.command('Target.closeTarget', {targetId: 'target-1'}), {success: true});
  assert.deepEqual(await disconnected.promise, {mayCloseWindow: true});
  await chrome.context.close();
});

test('closing K closes the tabs it opened and their popups, never a tab of the owner', async () => {
  const chrome = await chromeWithK({openers: {2: 1, 3: 2, 6: 1}});
  chrome.page('https://example.invalid/');
  const {targetId} = await chrome.command('Target.createTarget', {url: 'https://example.invalid/'});
  assert.equal(targetId, 'target-101');
  // A link or script of K's page opened these: in K's group, or in a window of its own.
  chrome.event('chrome.tabs.onCreated', {id: 2, openerTabId: 1, groupId: 7, url: '', pendingUrl: 'https://a.invalid/'});
  chrome.event('chrome.tabs.onCreated', {id: 3, openerTabId: 2, groupId: -1, url: ''});
  // The owner opened this one (Ctrl+T) while K's tab was the visible one, and later gave it to K to work in.
  chrome.event('chrome.tabs.onCreated', {id: 4, openerTabId: 1, groupId: -1, url: '', pendingUrl: 'chrome://newtab/'});
  chrome.event('chrome.tabs.onCreated', {id: 4, openerTabId: 1, groupId: 7, url: 'https://owner.invalid/'});
  // So did they with this one, and they took over that one.
  chrome.event('chrome.tabs.onCreated', {id: 5, groupId: 7, url: 'https://owner.invalid/'});
  chrome.event('chrome.tabs.onCreated', {id: 6, openerTabId: 1, groupId: 7, url: ''});
  chrome.event('chrome.debugger.onDetach', {tabId: 6}, 'target_closed');
  // K's own tab was only let go for a moment, as Chrome does when a page moves to another process.
  chrome.event('chrome.debugger.onDetach', {tabId: 101}, 'target_closed');
  chrome.event('chrome.tabs.onCreated', {id: 101, groupId: 7, url: 'https://example.invalid/next'}, 'reattached');
  // Some events carry no details.
  chrome.event('chrome.debugger.onEvent', {tabId: 1}, 'Runtime.executionContextsCleared', null);
  await waitFor(() => chrome.told.some(({params}) => params?.targetInfo?.targetId === 'target-3'), 'popup unknown');
  await chrome.context.close();
  await waitFor(() => chrome.done.includes('K page gone'), 'K left its own page open');
  assert.equal(chrome.done[0], 'K page', 'the window is held before its last tab closes');
  assert.deepEqual(chrome.done.slice(1, -1).sort(), [1, 101, 2, 3].sort());
});

test('a tab the owner took over stays theirs even if they put it back immediately', async () => {
  const chrome = await chromeWithK({openers: {2: 1, 3: 1, 4: 2}});
  for (const id of [2, 3]) {
    chrome.event('chrome.tabs.onCreated', {id, openerTabId: 1, groupId: 7, url: ''});
    await waitFor(
      () => chrome.told.some(({params}) => params.targetInfo?.targetId === `target-${id}`),
      'popup unknown'
    );
    chrome.event('chrome.debugger.onDetach', {tabId: id}, 'target_closed');
  }
  for (const id of [2, 3])
    chrome.event('chrome.tabs.onCreated', {id, openerTabId: 1, groupId: 7, url: 'https://example.invalid/'});
  // What the page they gave back opens is theirs as well.
  chrome.event('chrome.tabs.onCreated', {id: 4, openerTabId: 2, groupId: 7, url: ''});
  // Told to close one of them, the AI still can.
  while (!(await chrome.command('Target.closeTarget', {targetId: 'target-3'})).success);
  await chrome.context.close();
  await waitFor(() => chrome.done.includes('K page gone'), 'K left its own page open');
  assert.deepEqual(chrome.done, [3, 'K page', 1, 'K page gone']);
});

test('a tab the owner takes over while K closes its tabs stays open', async () => {
  const chrome = await chromeWithK({
    openers: {2: 1},
    onKPage: () => chrome.event('chrome.debugger.onDetach', {tabId: 2}, 'target_closed')
  });
  chrome.event('chrome.tabs.onCreated', {id: 2, openerTabId: 1, groupId: 7, url: ''});
  await waitFor(() => chrome.told.some(({params}) => params.targetInfo?.targetId === 'target-2'), 'popup unknown');
  await chrome.context.close();
  await waitFor(() => chrome.done.includes('K page gone'), 'K left its own page open');
  assert.deepEqual(chrome.done, ['K page', 1, 'K page gone']);
});

test('an explicit keep leaves every page open and a stop discards only an unused startup tab', async () => {
  for (const [url, empty, discardBlank] of [
    ['https://accounts.example.invalid/signin', true, true],
    ['about:blank', true, false],
    ['about:blank', false, true]
  ]) {
    const chrome = await chromeWithK({detachFails: true});
    chrome.page(url, empty);
    assert.deepEqual(await chrome.context.close({leaveTabs: true, discardBlank}), [tabRef(1)], url);
    assert.deepEqual(chrome.done, [], url);
  }
  // Stopped before the AI opened anything in the later connection: only its blank tab is of no use.
  const stopped = await chromeWithK({leftTabs: [tabRef(41)]});
  stopped.page('about:blank');
  assert.deepEqual(await stopped.context.close({leaveTabs: true, discardBlank: true}), [tabRef(41)]);
  await waitFor(() => stopped.done.includes('K page gone'), 'K left its own page open');
  assert.deepEqual(stopped.done, ['K page', 1, 'K page gone']);
});

test('a failed attach stays unconfirmed, a reused ID is not closed and only the matching tab is removed', async () => {
  // Another conversation works in tab 42 by now.
  const later = await chromeWithK({
    leftTabs: [tabRef(41), tabRef(42), {id: 43, targetId: 'prior-session'}],
    taken: [42]
  });
  later.page('https://example.invalid/');
  assert.deepEqual(await later.context.close(), [{id: 42, targetId: null}]);
  await waitFor(() => later.done.includes('K page gone'), 'K left its own page open');
  assert.deepEqual(later.done.slice(1, -1).sort(), [1, 41]);
});

test('K holds the window only while its last tab closes, also when the AI closes that tab itself', async () => {
  const chrome = await chromeWithK();
  chrome.page('https://example.invalid/');
  const {targetId} = await chrome.command('Target.createTarget', {url: 'https://example.invalid/'});
  // The owner gave K this tab, and the AI is told to close it.
  chrome.event('chrome.tabs.onCreated', {id: 5, groupId: 7, url: 'https://owner.invalid/'});
  while (!(await chrome.command('Target.closeTarget', {targetId: 'target-5'})).success);
  assert.deepEqual(await chrome.command('Target.closeTarget', {targetId}), {success: true});
  assert.deepEqual(chrome.done, [5, 101], 'another tab of K still holds the window');
  void chrome.command('Target.closeTarget', {targetId: 'target-1'});
  await waitFor(() => chrome.done.includes('K page gone'), 'K left its own page open');
  assert.deepEqual(chrome.done.splice(0), [5, 101, 'K page', 1, 'K page gone']);
  await chrome.context.close();
  assert.deepEqual(chrome.done, [], 'nothing is left to close');
});

test('a page of K asking "Leave this page?" is left, and its other questions are declined', async () => {
  const chrome = await chromeWithK({
    leftTabs: [tabRef(41)],
    dialogs: {1: ['confirm', 'beforeunload'], 41: ['beforeunload']},
    // The owner gave K tab 5 to work in: only they answer what it asks.
    onKPage: () => void chrome.ask(5, 'beforeunload')
  });
  chrome.page('https://example.invalid/form');
  chrome.event('chrome.tabs.onCreated', {id: 5, groupId: 7, url: 'https://owner.invalid/'});
  // The AI itself answers what a page asks while it works there.
  void chrome.ask(1, 'prompt');
  await waitFor(() => chrome.told.some(({params}) => params.targetInfo?.targetId === 'target-5'), 'tab 5 is unknown');
  await chrome.context.close();
  await waitFor(() => chrome.done.includes('K page gone'), 'K left its own page open');
  // Playwright would answer a question K has answered once more, and nobody would handle that error.
  assert.deepEqual(
    chrome.told.filter(({method}) => method === 'Page.javascriptDialogOpening').map(({params}) => params.type),
    ['prompt', 'beforeunload'],
    'only what the AI or the owner answers'
  );
  assert.deepEqual(
    chrome.done.slice(1, -1).sort(),
    [1, 41, 'beforeunload accepted', 'beforeunload accepted', 'confirm dismissed'].sort()
  );
});

test('a tab that never closes does not keep K waiting', async t => {
  const chrome = await chromeWithK({answersRemove: false});
  chrome.page('https://example.invalid/');
  t.mock.timers.enable({apis: ['setTimeout']});
  syncBuiltinESMExports();
  try {
    let closed = false;
    const closing = chrome.context.close().then(left => {
      closed = true;
      return left;
    });
    while (!chrome.done.includes('K page')) await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(2999);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(closed, false);
    t.mock.timers.tick(1);
    assert.deepEqual(await closing, [{id: 1, targetId: null}]);
  } finally {
    t.mock.timers.reset();
    syncBuiltinESMExports();
  }
});

test('the end of the connection is reported once, whoever ended it', async () => {
  for (const [end, left] of [
    ['close', []],
    ['hangUp', [tabRef(1)]],
    // A dropped connection alone cannot tell us whether Chrome itself died.
    ['die', [tabRef(1)]]
  ]) {
    let reported = 0;
    const chrome = await chromeWithK({onClosed: () => reported++});
    chrome.page('https://example.invalid/');
    await (chrome[end] ?? chrome.context[end])();
    await waitFor(() => reported, 'the end was not reported');
    const began = Date.now();
    assert.deepEqual(await chrome.context.close(), left, end);
    assert.equal(reported, 1, end);
    assert.ok(Date.now() - began < 2000, 'a Chrome that is gone is not waited for');
  }
});
