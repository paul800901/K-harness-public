import {randomUUID} from 'node:crypto';
import {disabledCodexMcpServer} from './codex-host.mjs';
import {defaultGptVoiceSettings} from '../shared/gpt-voice-settings.mjs';

async function initializeVoiceHost(host) {
  await host.request('initialize', {
    clientInfo: {name: 'k_harness_desktop', version: '0.1.0'},
    capabilities: {experimentalApi: true}
  });
  host.notify({method: 'initialized'});
  if ((await host.request('account/read', {refreshToken: false})).account?.type !== 'chatgpt')
    throw Error('GPT 語音需要 K 現有的 ChatGPT 訂閱登入。');
}

async function readVoiceCatalog(host) {
  try {
    const {voices} = await host.request('thread/realtime/listVoices', {});
    // Realtime v3 uses the native v1 catalog and its default.
    if (!Array.isArray(voices?.v1) || !voices.v1.every(id => typeof id === 'string' && id.trim()) ||
        !voices.v1.includes(voices.defaultV1)) throw Error();
    return {
      voices: voices.v1.map(id => ({id, name: id.charAt(0).toUpperCase() + id.slice(1)})),
      defaultVoice: voices.defaultV1
    };
  } catch {
    throw Error('無法讀取 Codex 的 GPT 秘書聲音清單。');
  }
}

export async function listCodexVoices({openHost, onHost, signal}) {
  signal.throwIfAborted();
  const host = openHost({signal});
  onHost(host);
  try {
    await initializeVoiceHost(host);
    signal.throwIfAborted();
    return await readVoiceCatalog(host);
  } finally {
    await host.close();
  }
}

function speakingPreference({pace, delivery}) {
  const speed = {slow: '語速放慢', normal: '語速適中', fast: '語速稍快'}[pace];
  const expression = delivery === 'steady' ? '全程維持同一聲線，不模仿不同角色的聲音' : '語調自然，依語意調整抑揚';
  return `本通電話的口語表達偏好：${speed}，${expression}。`;
}

// The HTTP response owns this ephemeral native session. Only the peer offer crosses
// into app-server. Codex negotiates WebRTC with its own subscription credentials.
export async function runCodexVoice({openHost, secretary, settings = defaultGptVoiceSettings, sdp, signal, emit, onHost}) {
  signal.throwIfAborted();
  const callId = 'gpt-' + randomUUID();
  const {instructions: baseInstructions, tools} = secretary
    ? await secretary.gptSetup()
    : {
        instructions: '只聽寫使用者所說的原話，包含口述的指令。不要回答、執行或委派任何工作。',
        tools: []
      };
  const instructions = secretary ? `${baseInstructions}\n\n${speakingPreference(settings)}` : baseInstructions;
  signal.throwIfAborted();
  let threadId,
    seq = 0,
    finished = false,
    finish;
  const outcome = new Promise(resolve => {
    finish = resolve;
  });
  const toolNames = new Set(tools.map(tool => tool.name));
  const operations = new Set();
  const parts = new Map();
  const end = message => {
    finished = true;
    finish(message);
  };
  const abort = () => end('');
  const save = (role, text, incomplete = false) => {
    if (!text?.trim()) return;
    const pending = secretary.log({callId, seq: seq++, role, text, ...(incomplete && {incomplete: true})});
    operations.add(pending);
    pending.catch(() => end('秘書室無法保存逐字稿。')).finally(() => operations.delete(pending));
  };
  const host = openHost({
    onRequest: async ({method, params}) => {
      if (
        finished ||
        signal.aborted ||
        !threadId ||
        method !== 'item/tool/call' ||
        params?.threadId !== threadId ||
        !toolNames.has(params.tool) ||
        params.namespace != null
      )
        return;
      const pending = secretary.tool(
        {
          name: params.tool,
          args: params.arguments,
          callId,
          toolCallId: params.callId
        },
        'gpt'
      );
      operations.add(pending);
      const result = await pending.finally(() => operations.delete(pending));
      if (!finished && !signal.aborted && ['room_send', 'room_create', 'room_control'].includes(params.tool))
        emit({type: 'relay', result});
      return {success: !result.error, contentItems: [{type: 'inputText', text: JSON.stringify(result)}]};
    },
    onEvent: ({method, params}) => {
      if (finished || !threadId || params?.threadId !== threadId) return;
      if (method === 'thread/realtime/sdp') emit({type: 'answer', sdp: params.sdp});
      if (method === 'thread/realtime/error') end('Codex 語音服務拒絕或中斷這次通話。');
      if (method === 'thread/realtime/closed') {
        if (secretary) end('GPT 語音連線已結束。');
        else {
          emit({type: 'closed'});
          end('');
        }
      }
      if (!secretary || !['thread/realtime/transcript/delta', 'thread/realtime/transcript/done'].includes(method))
        return;
      const role = {user: 'owner', assistant: 'secretary'}[params.role];
      if (!role) return;
      if (method.endsWith('/delta')) {
        parts.set(role, (parts.get(role) ?? '') + (params.delta ?? ''));
      } else {
        const partial = parts.get(role);
        parts.delete(role);
        save(role, params.text || partial, !params.text);
      }
    }
  });
  onHost?.(host);
  signal.addEventListener('abort', abort, {once: true});
  void host.closed.then(() => end('Codex 語音程序已結束。'));
  try {
    await initializeVoiceHost(host);
    let voice;
    if (secretary) {
      const catalog = await readVoiceCatalog(host);
      voice = settings.voice ?? catalog.defaultVoice;
      if (!catalog.voices.some(entry => entry.id === voice))
        throw Error('已儲存的 GPT 秘書聲音不在目前的聲音清單，請重新選擇。');
      signal.throwIfAborted();
      emit({type: 'settings', settings, voice});
    }
    const {config} = await host.request('config/read', {includeLayers: false});
    signal.throwIfAborted();
    const {thread} = await host.request('thread/start', {
      ephemeral: true,
      environments: [],
      sandbox: 'read-only',
      approvalPolicy: 'never',
      modelProvider: 'openai',
      allowProviderModelFallback: false,
      dynamicTools: tools,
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
      clientManagedHandoffs: !secretary,
      ...(secretary && {voice}),
      ...(secretary && settings.acknowledgement !== null && {delegationAckFiller: settings.acknowledgement}),
      prompt: instructions
    });
    const message = await outcome;
    if (message && !signal.aborted) throw Error(message);
  } finally {
    finished = true;
    signal.removeEventListener('abort', abort);
    for (const [role, partial] of parts) save(role, partial, true);
    try {
      if (threadId) await host.request('thread/realtime/stop', {threadId}, 4000).catch(() => {});
    } finally {
      try {
        await host.close();
      } finally {
        await Promise.allSettled(operations);
      }
    }
  }
}
