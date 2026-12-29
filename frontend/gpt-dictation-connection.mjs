// Keep signaling attached to this fetch. Aborting it releases the corresponding
// app-server even when the phone disappears before it receives the SDP answer.
export async function connectGptVoice({
  stream,
  signal,
  onTrack,
  onEvent,
  onRemoteEvent,
  route = 'dictation/gpt',
  exchangeOffer,
  fetchImpl = fetch,
  Peer = RTCPeerConnection
}) {
  signal.throwIfAborted();
  const pc = new Peer();
  const channel = pc.createDataChannel('oai-events');
  let signalingClosed = false;
  const close = () => pc.close();
  const connecting = setTimeout(() => {
    if (!signal.aborted) onEvent({type: 'error', message: 'GPT 語音連線逾時。'});
  }, 30000);
  signal.addEventListener('abort', close, {once: true});
  try {
    for (const track of stream.getAudioTracks()) pc.addTrack(track, stream);
    pc.ontrack = event => {
      if (!signal.aborted) onTrack?.(event.track);
    };
    pc.onconnectionstatechange = () => {
      if (!signal.aborted && ['failed', 'disconnected', 'closed'].includes(pc.connectionState))
        onEvent({type: 'error', message: 'GPT 語音連線中斷。'});
    };
    channel.onopen = () => {
      if (signal.aborted) return;
      clearTimeout(connecting);
      onEvent({
        type: 'ready',
        receiverReport: async () => {
          const stats = await pc.getStats();
          return [...stats.values()].find(s => s.type === 'remote-inbound-rtp' && s.kind === 'audio')?.timestamp;
        },
        finishInput: () => channel.send(JSON.stringify({type: 'session.close'}))
      });
    };
    channel.onmessage = event => {
      if (!signal.aborted) {
        try {
          onRemoteEvent?.(JSON.parse(event.data));
        } catch {
          /* Unrelated native event. */
        }
      }
    };
    await pc.setLocalDescription(await pc.createOffer());
    signal.throwIfAborted();
    if (exchangeOffer) {
      const sdp = await exchangeOffer(pc.localDescription.sdp, signal);
      signal.throwIfAborted();
      await pc.setRemoteDescription({type: 'answer', sdp});
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, {once: true}));
      return;
    }
    const response = await fetchImpl('/api/' + route, {
      method: 'POST',
      signal,
      headers: {'Content-Type': 'application/json', 'X-K-Request': '1', 'X-K-Command': crypto.randomUUID()},
      body: JSON.stringify({sdp: pc.localDescription.sdp})
    });
    if (!response.ok) throw Error((await response.json()).error ?? 'GPT 語音連線失敗。');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (!signal.aborted) {
      const {done, value} = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, {stream: true});
      let next;
      while ((next = buffer.indexOf('\n')) >= 0) {
        const event = JSON.parse(buffer.slice(0, next));
        buffer = buffer.slice(next + 1);
        if (signal.aborted) return;
        if (event.type === 'answer') await pc.setRemoteDescription({type: 'answer', sdp: event.sdp});
        else if (event.type === 'error') throw Error(event.message);
        else {
          if (route === 'dictation/gpt' && event.type === 'closed') signalingClosed = true;
          await onEvent(event);
        }
      }
    }
    if (!signal.aborted && !signalingClosed) throw Error('GPT 語音連線已結束。');
    // Native signaling may finish before the data channel delivers its last transcript.
    // Keep that channel alive until the dictation adapter confirms session.closed or cancels.
    if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, {once: true}));
  } finally {
    clearTimeout(connecting);
    signal.removeEventListener('abort', close);
    pc.close();
  }
}
