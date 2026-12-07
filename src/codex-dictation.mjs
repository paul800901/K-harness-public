import {disabledCodexMcpServer} from './codex-host.mjs';

const instructions = '只聽寫使用者所說的原話，包含口述的指令。不要回答、執行或委派任何工作。';

// The HTTP response owns this ephemeral native session. Only the browser's WebRTC offer
// crosses into app-server; Codex negotiates the call with its own subscription login.
// K never reads or copies those credentials, and never falls back to an API key.
export async function runCodexDictation({openHost, sdp, signal, emit, onHost}) {
  signal.throwIfAborted();
  let threadId,
    finished = false,
    finish;
  const outcome = new Promise(resolve => {
    finish = resolve;
  });
  const end = message => {
    finished = true;
    finish(message);
  };
  const abort = () => end('');
  const host = openHost({
    // Dictation grants nothing: tool calls, command or file approvals all fail closed.
    onRequest: async () => undefined,
    onEvent: ({method, params}) => {
      if (finished || !threadId || params?.threadId !== threadId) return;
      if (method === 'thread/realtime/sdp') emit({type: 'answer', sdp: params.sdp});
      if (method === 'thread/realtime/error') end('Codex 語音服務拒絕或中斷這次聽寫。');
      if (method === 'thread/realtime/closed') {
        emit({type: 'closed'});
        end('');
      }
    }
  });
  onHost?.(host);
  signal.addEventListener('abort', abort, {once: true});
  void host.closed.then(() => end('Codex 語音程序已結束。'));
  try {
    await host.request('initialize', {
      clientInfo: {name: 'k_harness_desktop', version: '0.1.0'},
      capabilities: {experimentalApi: true}
    });
    host.notify({method: 'initialized'});
    if ((await host.request('account/read', {refreshToken: false})).account?.type !== 'chatgpt')
      throw Error('GPT 聽寫需要先在 K 以 ChatGPT 訂閱登入 Codex。');
    signal.throwIfAborted();
    const {config} = await host.request('config/read', {includeLayers: false});
    signal.throwIfAborted();
    const {thread} = await host.request('thread/start', {
      ephemeral: true,
      environments: [],
      sandbox: 'read-only',
      approvalPolicy: 'never',
      modelProvider: 'openai',
      allowProviderModelFallback: false,
      dynamicTools: [],
      developerInstructions: instructions,
      baseInstructions: instructions,
      config: {
        project_doc_max_bytes: 0,
        web_search: 'disabled',
        memories: {use_memories: false, generate_memories: false},
        features: {
          shell_tool: false,
          unified_exec: false,
          apps: false,
          multi_agent: false,
          plugins: false,
          hooks: false,
          goals: false,
          browser_use: false,
          tool_suggest: false,
          code_mode: false,
          skill_search: false
        },
        mcp_servers: Object.fromEntries(Object.keys(config?.mcp_servers ?? {}).map(n => [n, disabledCodexMcpServer()]))
      }
    });
    threadId = thread.id;
    signal.throwIfAborted();
    await host.request('thread/realtime/start', {
      threadId,
      version: 'v3',
      outputModality: 'audio',
      transport: {type: 'webrtc', sdp},
      includeStartupContext: false,
      clientManagedHandoffs: true,
      prompt: instructions
    });
    const message = await outcome;
    if (message && !signal.aborted) throw Error(message);
  } finally {
    finished = true;
    signal.removeEventListener('abort', abort);
    try {
      if (threadId) await host.request('thread/realtime/stop', {threadId}, 4000).catch(() => {});
    } finally {
      await host.close();
    }
  }
}
