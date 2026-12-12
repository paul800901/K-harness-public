import {connectGptVoice} from './gpt-dictation-connection.mjs';

// Frames are kept by the normal recorder for an explicit retry. This stream
// plays them toward the service as they arrive, including those captured while
// the subscription and peer connection were starting. It never plays a reply.
export function createGptDictation({connect = connectGptVoice, createContext = () => new AudioContext(), normalize}) {
  let active;
  function begin(signal) {
    const abort = new AbortController();
    const context = createContext();
    const dest = context.createMediaStreamDestination();
    const run = {
      abort,
      context,
      dest,
      pending: [],
      turns: new Map(),
      next: 0,
      peer: null,
      hasSignal: false,
      pendingUsers: new Set(),
      closing: false,
      closed: false,
      error: null,
      changed: null
    };
    active = run;
    const close = () => {
      if (abort.signal.aborted) return;
      abort.abort();
      dest.stream.getTracks().forEach(t => t.stop());
      void context.close().catch(() => {});
      signal.removeEventListener('abort', close);
      run.changed?.();
    };
    run.close = close;
    signal.addEventListener('abort', close, {once: true});
    if (signal.aborted) {
      close();
      return run;
    }
    const fail = error => {
      if (abort.signal.aborted || (run.closed && !run.pendingUsers.size)) return; // Normal peer teardown after final delivery.
      run.error = error;
      close();
    };
    void context.resume().catch(fail);
    void connect({
      stream: dest.stream,
      signal: abort.signal,
      route: 'dictation/gpt',
      onEvent(event) {
        if (abort.signal.aborted) return;
        if (event.type === 'error') return fail(Error(event.message));
        if (event.type === 'closed') {
          if (!run.closing) fail(Error('GPT 聽寫連線提早結束。'));
          return; // Only the data channel can confirm the final transcript was delivered.
        }
        if (event.type === 'ready') {
          run.peer = event;
          for (const [samples, rate, level] of run.pending) schedule(run, samples, rate, level);
          run.pending = [];
          run.changed?.();
        }
      },
      onRemoteEvent(event) {
        if (abort.signal.aborted) return;
        if (event.type === 'session.closed') {
          if (!run.closing) return fail(Error('GPT 聽寫連線提早結束。'));
          run.closed = true;
        }
        if (event.type === 'input_transcript.added') run.pendingUsers.add(null);
        if (event.type === 'turn.created' && event.turn?.role === 'user') {
          const id = event.turn.id;
          if (typeof id !== 'string') run.pendingUsers.add(null);
          else if (!run.turns.has(id)) {
            run.pendingUsers.add(id);
            run.turns.set(id, ''); // Preserve speaking order even if two turns finish out of order.
          }
        }
        if (event.type === 'turn.done' && event.turn?.role === 'user') {
          if (typeof event.turn.id !== 'string' || typeof event.turn.transcript !== 'string')
            return fail(Error('GPT 無法確認聽寫段落已完整結束。'));
          run.turns.set(event.turn.id, event.turn.transcript);
          run.pendingUsers.delete(event.turn.id);
          run.pendingUsers.delete(null);
        }
        run.changed?.();
      }
    }).catch(error => {
      if (!abort.signal.aborted) fail(error);
    });
    return run;
  }

  function schedule(run, samples, rate, level) {
    if (!run.peer) {
      run.pending.push([samples, rate, level]);
      return;
    }
    const ctx = run.context,
      buffer = ctx.createBuffer(1, samples.length, rate);
    buffer.copyToChannel(samples, 0);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(run.dest);
    const start = Math.max(ctx.currentTime + 0.035, run.next);
    run.next = start + buffer.duration;
    run.hasSignal ||= level >= 0.0005;
    source.onended = () => source.disconnect();
    source.start(start);
  }

  async function finish(audioBase64, signal) {
    const retry = !active;
    const run = active ?? begin(signal);
    const close = () => run.close();
    signal.addEventListener('abort', close, {once: true});
    try {
      signal.throwIfAborted();
      if (retry) {
        const bytes = Uint8Array.from(atob(audioBase64), c => c.charCodeAt(0));
        const clip = await run.context.decodeAudioData(bytes.buffer);
        const frames = clip.getChannelData(0);
        for (let i = 0; i < frames.length; i += 4096) {
          const block = frames.subarray(i, i + 4096);
          const level = Math.sqrt(block.reduce((sum, x) => sum + x * x, 0) / block.length);
          schedule(run, block, clip.sampleRate, level);
        }
      }
      // Wait for new remote receiver reports after the last local frame has played.
      // Sending session.close immediately can finalize a turn before its last word.
      let drainStart,
        priorReport,
        reportChanges = 0;
      for (;;) {
        signal.throwIfAborted();
        if (run.error) throw run.error;
        if (run.abort.signal.aborted) throw Error('已取消 GPT 聽寫。');
        if (run.closed && !run.pendingUsers.size) break;
        if (run.peer && !run.closing && run.context.state !== 'running') {
          // A user gesture can resume a suspended context. Some browsers leave resume() pending indefinitely.
          let timer;
          try {
            await Promise.race([
              run.context.resume().catch(() => {}),
              new Promise(resolve => { timer = setTimeout(resolve, 1000); })
            ]);
          } finally {
            clearTimeout(timer);
          }
          signal.throwIfAborted();
          if (run.error) throw run.error;
          if (run.abort.signal.aborted) throw Error('已取消 GPT 聽寫。');
          if (run.context.state !== 'running') throw Error('GPT 聽寫的音訊已暫停，錄音已保留。');
        }
        if (run.peer && run.context.currentTime >= run.next) {
          drainStart ??= performance.now();
          const elapsed = performance.now() - drainStart;
          if (!run.closing) {
            const stamp = await run.peer.receiverReport();
            if (Number.isFinite(stamp)) {
              if (priorReport !== undefined && stamp > priorReport) reportChanges++;
              priorReport = stamp;
            }
            if (reportChanges >= 2 && elapsed >= 2200 && !run.pendingUsers.size) {
              run.closing = true;
              run.peer.finishInput();
            }
          }
          if (elapsed > 12000) throw Error('GPT 尚未確認最後一段完整辨識，錄音已保留。');
        }
        await new Promise(resolve => {
          const timer = setTimeout(resolve, 200);
          run.changed = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }
      const text = [...run.turns.values()]
        .map(s => s.trim())
        .filter(Boolean)
        .join('\n');
      run.close();
      if (!text && run.hasSignal) throw Error('GPT 沒有傳回這段錄音的文字，錄音已保留。');
      return text ? await normalize(text, signal) : {ok: true, text: ''};
    } catch (error) {
      if (signal.aborted || /\p{Script=Han}/u.test(error.message)) throw error;
      throw Error('GPT 聽寫中斷，錄音已保留。');
    } finally {
      signal.removeEventListener('abort', close);
      run.close();
      if (active === run) active = null;
    }
  }
  return {
    prepareTranscription: signal => {
      begin(signal);
    },
    onFrame(samples, rate, level) {
      if (active && !active.error && !active.abort.signal.aborted) schedule(active, samples, rate, level);
    },
    requestTranscription: finish
  };
}
