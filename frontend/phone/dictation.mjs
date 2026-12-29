import {useLayoutEffect, useRef, useState} from 'react';
import {Converter} from 'opencc-js/cn2t';
import {createNativeDictationSession} from '../native-dictation.mjs';
export const speechGap = '〔未辨識〕';
let convert;
export function normalize(value, bundled = false) {
  // Android's Taiwan model already emits Traditional Chinese. Preserve its names.
  let source = value;
  if (bundled) {
    // X-ASR emits Simplified Chinese, including ambiguous characters like 后 and 里.
    convert ??= Converter({from: 'cn', to: 'tw'});
    source = convert(value).replace(/([，。！？、；：]) +(?=\p{Script=Han})/gu, '$1');
  }
  const text = source.replace(/\bdeep seek\b/gi, 'DeepSeek')
    .replace(/\bgrog\b/gi, 'Grok').replace(/\banti-gravity\b/gi, 'Antigravity').trim();
  if (!text) throw Error('沒有辨識到語音。');
  return {ok: true, text};
}

// The packaged phone page sends WAV only to a local recognizer.
function exchange(id, data, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const cleanup = () => {
      window.removeEventListener('k-phone-voice', receive);
      signal.removeEventListener('abort', abort);
    };
    const abort = () => { cleanup(); reject(signal.reason); };
    function receive({detail}) {
      if (detail?.id !== id || !['text', 'error'].includes(detail.type)) return;
      cleanup();
      if (detail.type === 'error') reject(Error(detail.value));
      else resolve(detail.value);
    }
    window.addEventListener('k-phone-voice', receive);
    signal.addEventListener('abort', abort, {once: true});
    try { window.KPhone.recognize(id, data); }
    catch { cleanup(); reject(Error('手機無法啟動聽寫。')); }
  });
}

function recorder(id, bundled, callbacks) {
  return createNativeDictationSession({
    requestTranscription: async (audio, signal) => normalize(await exchange(id, audio, signal), bundled),
    ...callbacks
  });
}

export function usePhoneVoice(current) {
  const latest = useRef(current);
  const active = useRef(null);
  const [state, setState] = useState('');
  const [failures, setFailures] = useState({});
  const [bundled, choose] = useState(current.initialBundled);
  const room = current.room;
  const issue = failures[room];
  function dismiss() {
    setFailures(old => {
      const next = {...old};
      delete next[room];
      return next;
    });
  }
  function finish(run) {
    if (active.current !== run) return false;
    active.current = null;
    run.detach();
    run.session?.cancel();
    window.KPhone?.endVoice?.(run.id);
    setState('');
    return true;
  }
  function cancel() {
    if (active.current) finish(active.current);
  }
  useLayoutEffect(() => {
    const pause = () => {
      const run = active.current;
      if (run && finish(run)) setFailures(old => ({...old, [run.room]: {
        message: '已離開手機 K，這次聽寫已取消。', audio: run.retryAudio, bundled: run.bundled
      }}));
    };
    window.addEventListener('k-phone-pause', pause);
    window.addEventListener('pagehide', pause);
    return () => {
      window.removeEventListener('k-phone-pause', pause);
      window.removeEventListener('pagehide', pause);
      cancel();
    };
  }, []);
  useLayoutEffect(() => {
    latest.current = current;
    const run = active.current;
    if (run && !current.exists(run.room)) cancel();
    else if (run && (room !== run.room || current.blocked || current.setting !== run.setting)) {
      run.draftOnly = true;
      if (!run.session || run.session.getState() === 'starting') cancel();
      else run.session.stop(false);
    }
    if (Object.keys(failures).some(id => !current.exists(id)))
      setFailures(Object.fromEntries(Object.entries(failures).filter(([id]) => current.exists(id))));
  });

  function begin(retry = false) {
    if (!room || active.current || (retry && !issue?.audio)) return;
    const id = crypto.randomUUID();
    const run = {room, id, retryAudio: retry && issue.audio, bundled: retry ? issue.bundled : bundled, setting: current.setting, draft: current.read(room)};
    active.current = run;
    dismiss();
    setState('starting');
    const fail = (error, info) => {
      if (!finish(run)) return;
      const message = /\p{Script=Han}/u.test(error) ? error : '無法聽寫，請確認麥克風權限。';
      const audio = info?.audioBase64 || (retry && issue.audio);
      setFailures(old => ({...old, [room]: {message, audio, bundled: run.bundled}}));
    };
    const ready = ({detail}) => {
      if (detail?.id !== id || active.current !== run) return;
      run.detach();
      if (detail.type !== 'ready') return fail(detail.value);
      run.session = recorder(id, run.bundled, {
        onState: phase => { if (active.current === run && phase !== 'idle') setState(phase); },
        onError: fail,
        onResult({text, send}) {
          if (!text) return fail('沒有錄到聲音。');
          if (!finish(run)) return;
          const now = latest.current;
          if (!now.exists(room)) return;
          const before = now.read(room);
          const next = before + (before && !/\s$/.test(before) ? '\n' : '') + text;
          now.save(room, next);
          if (send && !next.includes(speechGap) && !run.draftOnly && !now.blocked && now.canSend && room === now.room &&
              now.setting === run.setting && before === run.draft && now.send(room, next.trim()))
            now.save(room, '');
        }
      });
      if (retry) run.session.retry(issue.audio, false);
      else run.session.start();
    };
    const timer = setTimeout(() => fail('請回到手機 K，再點一次聽寫。'), 5000);
    run.detach = () => {
      clearTimeout(timer);
      window.removeEventListener('k-phone-voice', ready);
    };
    window.addEventListener('k-phone-voice', ready);
    try { window.KPhone.beginVoice(id, run.bundled, retry); }
    catch { fail('這個手機版本無法啟動聽寫。'); }
  }

  return {
    bundled: active.current && active.current.room === room ? active.current.bundled : bundled, choose, begin, cancel, dismiss, issue,
    busy: !!state, state: active.current?.room === room ? state : '',
    stop: send => active.current?.session?.stop(send)
  };
}
