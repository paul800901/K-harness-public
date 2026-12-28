import {createServer} from 'node:http';
import {randomBytes} from 'node:crypto';
import {createRequire} from 'node:module';
import {setTimeout as delay} from 'node:timers/promises';
import {WebSocketServer} from 'ws';
import {chromium} from 'playwright';
import {openKChromePage} from './k-chrome-page.mjs';

const require = createRequire(import.meta.url);

function cleanText(text, max = 200) {
  if (typeof text !== 'string') return '';
  return text.replace(/[\x00-\x1f\x7f-\x9f]/gu, '').slice(0, max);
}

// Chrome remains the owner of its tabs and login state. Closing this bridge
// closes the tabs K itself opened and detaches from the rest; it must never
// close the owner's tabs or browser, or erase data.
export async function createChromeExtensionContext({
  mode,
  extensionId,
  timeoutMs = 90000,
  openConnectPage,
  // Tabs a cut-off connection of the same work left open; they are closed with this one's.
  leftTabs = [],
  onClosed = () => {},
  protocolFactory,
  connectBrowser = chromium.connectOverCDP.bind(chromium)
} = {}) {
  if (!['regular', 'incognito'].includes(mode)) throw Error('Choose regular or incognito explicitly.');
  if (!/^[a-p]{32}$/.test(extensionId ?? '')) throw Error('K browser extension identity is invalid.');
  const {ExtensionProtocolV2} = protocolFactory ? {} : require('../browser-extension/extension-protocol.cjs');
  const nonce = randomBytes(32).toString('hex'),
    cdpToken = randomBytes(32).toString('hex');
  const http = createServer((_req, res) => res.writeHead(404).end());
  const wsServer = new WebSocketServer({noServer: true, maxPayload: 32 * 1024 * 1024});
  let extension,
    cdp,
    browser,
    statusWs,
    lastStage,
    disconnectReason,
    isReady = false,
    closed = false,
    nextId = 0,
    readyResolve,
    readyReject;
  const pending = new Map();
  // A numeric Chrome tab ID can be reused after a crash. Keep the CDP target identity
  // that the relay already reads on attach, both for popups and across connections.
  const ownTabs = new Map(),
    earlier = new Map(leftTabs.map(({id, targetId}) => [id, targetId])),
    detached = new Set(),
    newTabs = new Set(),
    removing = new Set(),
    removalCommands = new Set();
  let initialized = false,
    firstTab,
    leaveOnClose,
    removedDuringClose = false,
    lastOwnTabRemoved = false;
  function rememberOwnTab(id, targetId) {
    ownTabs.set(id, targetId);
    lastOwnTabRemoved = false;
  }
  function trackOwnTabs(method, [subject, source] = []) {
    if (method === 'extension.initialized') initialized = true;
    else if (method === 'chrome.tabs.onRemoved') {
      ownTabs.delete(subject);
      earlier.delete(subject);
      newTabs.delete(subject);
      detached.delete(subject);
    } else if (method === 'chrome.debugger.onDetach') {
      const {tabId} = subject;
      if (ownTabs.delete(tabId)) detached.add(tabId);
      earlier.delete(tabId);
      newTabs.delete(tabId);
    } else if (method === 'chrome.tabs.onCreated') {
      const {id} = subject;
      earlier.delete(id);
      // Only the assistant's own reattach restores ownership. Even a quick drag back is the owner's.
      if (!initialized) {
        firstTab = id;
        rememberOwnTab(id, null);
      } else if (source === 'reattached' && detached.delete(id)) rememberOwnTab(id, null);
      else if (!detached.has(id) && !subject.url && !/^chrome:/i.test(subject.pendingUrl ?? '')) newTabs.add(id);
    }
  }
  function identifyTab(id, info) {
    // tabs.openerTabId can be the visible tab (even another room's), including for Ctrl+T.
    // TargetInfo points to the actual page that opened the popup.
    const popup = newTabs.delete(id) && info?.openerId && [...ownTabs.values()].includes(info.openerId);
    if (info?.targetId && (ownTabs.has(id) || popup)) rememberOwnTab(id, info.targetId);
  }
  // While K closes its tabs, nobody is there to answer "Leave this page?", which would keep one open.
  // Returns whether K answered. Playwright must not hear of that dialog, or it answers a second time.
  function answerDialog(method, [tab, event, params] = []) {
    if (method !== 'chrome.debugger.onEvent' || !removing.has(tab.tabId) || !ownTabs.has(tab.tabId)) return false;
    if (event !== 'Page.javascriptDialogOpening') return false;
    const answer = [tab, 'Page.handleJavaScriptDialog', {accept: params.type === 'beforeunload'}];
    void sendCommand('chrome.debugger.sendCommand', answer).catch(() => {});
    return true;
  }
  // Extension API events can overtake an earlier command's async response.
  // Playwright installs its Runtime listeners after receiving the frame tree.
  const frameTreeResponses = new Map();
  const ready = new Promise((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  void ready.catch(() => {});
  const sendCommand = (method, params, cleanupOnly, progress) =>
    new Promise((resolve, reject) => {
      if (closed || extension?.readyState !== 1) return reject(disconnected());
      const id = ++nextId;
      pending.set(id, {resolve, reject, progress});
      extension.send(JSON.stringify({id, method, params, cleanupOnly}));
      if (progress) progress.sent = true;
    });
  // Another connection may now own that page, or a new Chrome may have reused its number.
  async function takeOver([id, targetId]) {
    if (!targetId) return;
    try {
      await sendCommand('chrome.debugger.attach', [{tabId: id}, '1.3'], true);
      const result = await sendCommand('chrome.debugger.sendCommand', [{tabId: id}, 'Target.getTargetInfo']);
      if (!result?.targetInfo?.targetId) {
        if (earlier.has(id)) earlier.set(id, null);
        return;
      }
      if (!earlier.delete(id) || result.targetInfo.targetId !== targetId) return;
      rememberOwnTab(id, targetId);
      // For its "Leave this page?"; a page that hangs never answers this.
      void sendCommand('chrome.debugger.sendCommand', [{tabId: id}, 'Page.enable']).catch(() => {});
    } catch {
      // A refused or interrupted attach does not prove the tab is gone. Leave it alone.
      if (earlier.has(id)) earlier.set(id, null);
    }
  }
  async function removeTab(id) {
    const wasOwn = ownTabs.has(id),
      progress = {};
    removing.add(id);
    removalCommands.add(progress);
    try {
      const result = await sendCommand('chrome.tabs.remove', [id], undefined, progress);
      if (leaveOnClose !== undefined) removedDuringClose = true;
      ownTabs.delete(id);
      removing.delete(id);
      if (wasOwn && !ownTabs.size) lastOwnTabRemoved = true;
      return result;
    } finally {
      removalCommands.delete(progress);
    }
  }
  // Chrome keeps a saved "K" group for good when a window closes with the group's last tab,
  // so a page of K's own holds the window until K's last tabs are gone.
  async function removeTabs(ids, includeEarlier = false, stopSignal) {
    const own = ids.filter(id => ownTabs.has(id)),
      another = [...ownTabs.keys()].some(id => !ids.includes(id));
    const page = another || stopSignal?.aborted ? undefined : await openKChromePage();
    const progress = {};
    let pageOpened = false;
    if (page && !stopSignal?.aborted) {
      try {
        await sendCommand('chrome.tabs.create', [{url: page.url}], undefined, progress);
        pageOpened = true;
      } catch {}
    }
    // First all of these: the assistant hangs up as soon as it controls no tab any more.
    if (includeEarlier && !stopSignal?.aborted) await Promise.all([...earlier].map(takeOver));
    // The owner may have taken one over meanwhile.
    const targets = includeEarlier ? [...ownTabs.keys()] : ids.filter(id => ownTabs.has(id) || !own.includes(id));
    const results = await Promise.allSettled(
      targets.filter(id => !stopSignal?.aborted && !removing.has(id)).map(removeTab)
    );
    // A sent command without a reply may still open late; preserve the existing wait in that case.
    await page?.close({waitForOpen: pageOpened || (progress.sent === true && progress.replied !== true)});
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
    return results[0]?.value;
  }
  const sendTabCommand = async (method, params) => {
    if (method === 'chrome.tabs.remove') return removeTabs(params);
    const result = await sendCommand(method, params);
    if (method === 'chrome.tabs.create') rememberOwnTab(result.id, null);
    if (method === 'chrome.debugger.sendCommand' && params[1] === 'Target.getTargetInfo' && !params[0].sessionId)
      identifyTab(params[0].tabId, result?.targetInfo);
    return result;
  };
  const handler = protocolFactory ? protocolFactory(sendTabCommand) : new ExtensionProtocolV2(sendTabCommand);
  const disconnected = () =>
    Error(`K browser extension disconnected${disconnectReason ? `: ${disconnectReason}` : ''}.`);
  function stop() {
    if (closed) return;
    closed = true;
    readyReject(disconnected());
    for (const item of pending.values()) item.reject(disconnected());
    pending.clear();
    statusWs?.terminate();
    extension?.terminate();
    cdp?.terminate();
    wsServer.close();
    http.close();
    onClosed({
      mayCloseWindow: removedDuringClose || [...removalCommands].some(progress => progress.sent) ||
        (!leaveOnClose && lastOwnTabRemoved)
    });
  }
  http.on('upgrade', (req, socket, head) => {
    const local = ['127.0.0.1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
    const extensionRequest =
      req.url === `/extension/${nonce}` && req.headers.origin === `chrome-extension://${extensionId}` && !extension;
    const cdpRequest =
      req.url === `/cdp/${nonce}` && req.headers.authorization === `Bearer ${cdpToken}` && extension && !cdp;
    const statusRequest =
      req.url === `/status/${nonce}` && req.headers.origin === `chrome-extension://${extensionId}` && !statusWs;
    if (closed || !local || (!extensionRequest && !cdpRequest && !statusRequest)) {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    wsServer.handleUpgrade(req, socket, head, ws => {
      if (statusRequest) {
        // Progress side channel from the connect page. Its own failure or
        // close never stops the bridge; only a reported error before ready does.
        statusWs = ws;
        ws.on('error', () => {});
        ws.on('message', data => {
          let message;
          try {
            message = JSON.parse(data.toString());
          } catch {
            return;
          }
          if (cleanText(message?.stage)) lastStage = cleanText(message.stage);
          if (typeof message?.error === 'string' && !isReady) {
            readyReject(Error(`K 瀏覽器助手回報連線失敗：${cleanText(message.error)}`));
            stop();
          }
        });
      } else if (extensionRequest) {
        extension = ws;
        ws.on('message', async data => {
          try {
            const message = JSON.parse(data.toString());
            if (message.id) {
              const item = pending.get(message.id);
              if (!item) throw Error('Unexpected extension response.');
              pending.delete(message.id);
              if (item.progress) item.progress.replied = true;
              message.error ? item.reject(Error(message.error)) : item.resolve(message.result);
            } else if (!answerDialog(message.method, message.params)) {
              trackOwnTabs(message.method, message.params);
              await handler.handleExtensionEvent(message.method, message.params);
            }
          } catch {
            stop();
          }
        });
        ws.on('close', (code, reason) => {
          disconnectReason = cleanText(reason?.toString()).trim() || undefined;
          stop();
        });
        ws.on('error', stop);
        Promise.resolve(handler.ready()).then(() => {
          isReady = true;
          readyResolve();
        }, readyReject);
      } else {
        cdp = ws;
        handler.connectOverCDP(message => {
          if (ws.readyState === 1) ws.send(JSON.stringify(message));
        });
        ws.on('message', async data => {
          let message;
          let frameTreeDone;
          try {
            message = JSON.parse(data.toString());
            const {id, method, params, sessionId} = message;
            if (method === 'Page.getFrameTree')
              frameTreeResponses.set(
                sessionId,
                new Promise(resolve => {
                  frameTreeDone = resolve;
                })
              );
            if (method === 'Runtime.enable') await frameTreeResponses.get(sessionId);
            let result;
            if (method === 'Browser.getVersion')
              result = {
                protocolVersion: '1.3',
                product: 'Chrome/K-Browser-Assistant',
                userAgent: 'K-Extension-Bridge/1'
              };
            else if (method === 'Browser.setDownloadBehavior') result = {};
            else {
              const handled = await handler.handleCDPCommand(method, params, sessionId);
              result = handled ? handled.result : await handler.forwardToExtension(method, params, sessionId);
            }
            if (ws.readyState === 1) ws.send(JSON.stringify({id, sessionId, result}));
          } catch (error) {
            if (message?.id && ws.readyState === 1)
              ws.send(JSON.stringify({id: message.id, sessionId: message.sessionId, error: {message: error.message}}));
            else stop();
          } finally {
            frameTreeDone?.();
            if (message?.method === 'Runtime.enable') frameTreeResponses.delete(message.sessionId);
          }
        });
        ws.on('close', stop);
        ws.on('error', stop);
      }
    });
  });
  const timer = setTimeout(() => {
    const timeoutMsg = lastStage
      ? `K 與 Chrome 擴充連線逾時（最後停在：${lastStage}）。若停在擴充背景程式這一步，可在 chrome://extensions 重新載入 K 瀏覽器助手後再試；沒有自動重試。`
      : 'K 與 Chrome 擴充連線逾時，連線頁沒有回報任何進度（可能未開啟，或擴充是舊版）。沒有自動重試。';
    readyReject(Error(timeoutMsg));
    stop();
  }, timeoutMs);
  try {
    await new Promise((resolve, reject) => {
      http.once('error', reject);
      http.listen(0, '127.0.0.1', resolve);
    });
    const host = `127.0.0.1:${http.address().port}`;
    const connectUrl = new URL(`chrome-extension://${extensionId}/connect.html`);
    connectUrl.searchParams.set('mcpRelayUrl', `ws://${host}/extension/${nonce}`);
    connectUrl.searchParams.set(
      'client',
      JSON.stringify({name: `K 瀏覽器助手 · ${mode === 'incognito' ? '無痕' : '一般'}`})
    );
    connectUrl.searchParams.set('protocolVersion', '2');
    connectUrl.searchParams.set('mode', mode);
    connectUrl.searchParams.set('newTab', 'true');
    if (openConnectPage) await openConnectPage(connectUrl.toString());
    else throw Error('K 需要瀏覽器助手的背景連線開啟連線頁；不改用命令列開啟連線頁。');
    await ready;
    browser = await connectBrowser(`ws://${host}/cdp/${nonce}`, {
      headers: {Authorization: `Bearer ${cdpToken}`},
      noDefaults: true,
      isLocal: true,
      timeout: 15000
    });
    browser.on('disconnected', stop);
    const context = browser.contexts()[0];
    if (!context) throw Error('Extension did not provide a browser context.');
    // Chrome permits a data URL as a new top-level tab, but rejects navigating
    // an existing tab to it through extension debugger Page.navigate. Keep the
    // real opaque data origin; do not substitute setContent or an HTTP page.
    context.openDataPage = async url => {
      if (typeof url !== 'string' || !/^data:/iu.test(url)) throw Error('A data URL is required.');
      url = new URL(url).href;
      const pageReady = context.waitForEvent('page', {timeout: 10000});
      void pageReady.catch(() => {});
      await handler.handleCDPCommand('Target.createTarget', {url});
      const page = await pageReady;
      await page.waitForURL(url, {timeout: 10000, waitUntil: 'domcontentloaded'});
      return page;
    };
    // A login form written into about:blank still has that URL. When in doubt leave it alone.
    async function emptyStartupTab() {
      if (ownTabs.size !== 1 || !ownTabs.has(firstTab)) return false;
      const pages = context.pages();
      if (pages.length !== 1 || pages[0].url() !== 'about:blank') return false;
      const empty = await Promise.race([
        pages[0]
          .evaluate(
            () =>
              location.href === 'about:blank' &&
              document.head?.innerHTML === '' &&
              document.body?.innerHTML === '' &&
              document.readyState === 'complete'
          )
          .catch(() => false),
        delay(300, false, {ref: false})
      ]);
      return empty && pages[0].url() === 'about:blank' && ownTabs.has(firstTab);
    }
    // Closes the tabs K opened, unless `leaveTabs` leaves them; resolves to those still open.
    context.close = async ({leaveTabs = false, discardBlank = false, stopSignal} = {}) => {
      leaveOnClose = leaveTabs;
      try {
        const blank = !closed && discardBlank && (await emptyStartupTab());
        if (!closed && (blank || (!leaveTabs && (ownTabs.size || earlier.size)))) {
          // A tab that never answers must not keep K waiting.
          await Promise.race([
            removeTabs(blank ? [firstTab] : [...ownTabs.keys()], !leaveTabs, stopSignal).catch(() => {}),
            delay(3000, undefined, {ref: false})
          ]);
        }
        await browser.close().catch(() => {});
        // A removal already sent to Chrome may finish late. Never send it a second time.
        return [...earlier, ...ownTabs].map(([id, targetId]) => ({id, targetId: removing.has(id) ? null : targetId}));
      } finally {
        stop();
      }
    };
    return context;
  } catch (error) {
    stop();
    // Playwright's own error hides why the extension hung up mid-connect.
    throw disconnectReason ? disconnected() : error;
  } finally {
    clearTimeout(timer);
  }
}
