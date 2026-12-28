import path from 'node:path';
import {mkdir, realpath} from 'node:fs/promises';
import {identifyBrowserServer} from './browser-mcp-config.mjs';

// Only the trusted K process constructs this registry. Its human methods and
// owner profile paths never enter a provider MCP configuration.
export function createOwnerBrowserRegistry({vault, outputRoot, gatewayFactory, testOnly = true}) {
  if (!path.isAbsolute(vault ?? '') || !path.isAbsolute(outputRoot ?? ''))
    throw Error('Absolute owner browser directories are required.');
  const entries = new Map(),
    sessions = new Set();
  async function childDirectory(base, key) {
    const resolved = await realpath(base);
    const target = path.join(resolved, key);
    await mkdir(target, {recursive: false}).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
    if ((await realpath(target)).toLowerCase() !== target.toLowerCase())
      throw Error('Browser directory cannot redirect through a link.');
    return target;
  }
  // A worker's browser belongs to the conversation it works for: `room` is that one's state.
  function session(room) {
    let active = null,
      changing = false,
      closing = false,
      closeOperation = null;
    const controller = {
      async config({conversationId, accessMode, provider}) {
        if (changing || closing) throw Error('Browser connection is changing.');
        changing = true;
        try {
          await controller.close();
          const modes =
            provider === 'codex'
              ? ['workspace-write', 'auto-review', 'danger-full-access']
              : provider === 'claude'
                ? ['claude-manual', 'claude-acceptEdits', 'claude-auto', 'claude-bypassPermissions', 'claude-dontAsk']
                : ['gemini', 'grok', 'deepseek'].includes(provider)
                  ? ['workspace-write', 'danger-full-access']
                  : [];
          if (!gatewayFactory || !modes.includes(accessMode)) return null;
          if (!/^[A-Za-z0-9-]{1,100}$/.test(conversationId ?? ''))
            throw Error('Invalid browser conversation identifier.');
          if (entries.has(conversationId))
            throw Error('Browser profile is already owned by another conversation connection.');
          const entry = {key: conversationId, room, gateway: null};
          active = entry;
          entries.set(entry.key, entry);
          sessions.add(controller);
          entry.closing = false;
          entry.opening = (async () => {
            entry.gateway = await gatewayFactory({
              profile: await childDirectory(vault, entry.key),
              directory: await childDirectory(outputRoot, entry.key)
            });
            const ai = entry.gateway.aiMcpServer;
            return identifyBrowserServer(
              {url: ai.url, http_headers: {...ai.headers}, startup_timeout_sec: 30, tool_timeout_sec: 120},
              entry.key
            );
          })();
          try {
            const server = await entry.opening;
            if (entry.closing || entries.get(entry.key) !== entry)
              throw Error('Browser owner was closed while opening.');
            return server;
          } catch (error) {
            if (!entry.closing && entries.get(entry.key) === entry) {
              entries.delete(entry.key);
              if (active === entry) active = null;
              sessions.delete(controller);
            }
            throw error;
          }
        } finally {
          changing = false;
        }
      },
      async close() {
        if (closeOperation) return closeOperation;
        closing = true;
        const entry = active;
        if (entry) entry.closing = true;
        closeOperation = (async () => {
          try {
            if (entry?.opening) await entry.opening.catch(() => {});
            await entry?.gateway?.close();
            if (entry && entries.get(entry.key) === entry) entries.delete(entry.key);
            if (active === entry) active = null;
            sessions.delete(controller);
          } finally {
            closing = false;
            closeOperation = null;
          }
        })();
        return closeOperation;
      }
    };
    return controller;
  }
  // The main AI's turn in this conversation ended; its gateway decides what stays open.
  // The owner's stop ends the workers as well, and the pages those have open are theirs too.
  async function endTurn(state, {finished}) {
    const own = entries.get(state.browserAccess?.sessionKey),
      ended = [...entries.values()].filter(entry => entry === own || (!finished && entry.room === state));
    await Promise.all(ended.map(entry => entry.gateway?.endTurn({finished})));
  }
  // Only the browser state is readable from K's UI; the AI drives the browser through MCP.
  async function request(_root, state, threadId, route) {
    if (route !== '/state') throw Error('Unsupported browser route.');
    if (!threadId || threadId !== state.threadId) throw Error('對話已切換，請重新開啟瀏覽器分頁。');
    const key = state.browserAccess?.sessionKey;
    if (!state.browserAccess?.enabled || !key) return {available: false, busy: false, error: '此對話尚未啟用瀏覽器。'};
    const entry = entries.get(key);
    if (!entry?.gateway)
      return {
        available: false,
        busy: false,
        recoveryRequired: true,
        error: '瀏覽器連線已結束，請重新開啟原對話。'
      };
    const result = await entry.gateway.getState();
    if (entries.get(key) !== entry) throw Error('瀏覽器連線已變更，結果已捨棄。');
    if (state.threadId !== threadId || state.browserAccess?.sessionKey !== key || !state.browserAccess?.enabled)
      throw Error('對話已切換，結果已捨棄。');
    // This UI label is selected by the trusted owner, never by an AI tool.
    return {...result, testOnly: testOnly !== false};
  }
  return {
    session,
    request,
    endTurn,
    async close() {
      const results = await Promise.allSettled([...sessions].map(item => item.close()));
      const errors = results.filter(x => x.status === 'rejected').map(x => x.reason);
      if (errors.length) throw new AggregateError(errors, 'Browser shutdown was not confirmed.');
    }
  };
}
