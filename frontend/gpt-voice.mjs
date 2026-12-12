import {createVoiceOutput} from './voice-call.mjs';

import {connectGptVoice} from './gpt-dictation-connection.mjs';

export function startGptSecretary({
  onUpdate,
  mic,
  volume = 1,
  media = navigator.mediaDevices,
  win = window,
  doc = document,
  AudioContextImpl = globalThis.AudioContext ?? globalThis.webkitAudioContext,
  AudioElement = globalThis.Audio,
  connect = connectGptVoice
}) {
  const view = {
    provider: 'gpt',
    phase: 'connecting',
    ended: false,
    muted: false,
    volume,
    canAdjustVolume: false,
    notice: ''
  };
  const abort = new AbortController();
  let stream, remoteSource, remoteTrack, decoder;
  const context = new AudioContextImpl();
  void context.resume().catch(() => {});
  const update = patch => {
    Object.assign(view, patch);
    onUpdate({...view});
  };
  const speaker = createVoiceOutput(context, AudioElement, notice => update({notice}));
  view.canAdjustVolume = !!speaker.gain;
  if (speaker.gain) speaker.gain.gain.value = volume;
  const hidden = () => {
    if (doc.hidden) hangUp('K 切到背景，通話已掛斷。');
  };
  const offline = () => hangUp('網路中斷，通話已掛斷。');
  const leave = () => hangUp();
  const clearRemoteAudio = () => {
    remoteSource?.disconnect();
    remoteTrack?.stop();
    if (decoder) {
      decoder.pause();
      decoder.srcObject = null;
      decoder.remove();
    }
    remoteSource = remoteTrack = decoder = null;
  };
  function hangUp(notice = '') {
    if (abort.signal.aborted) return;
    abort.abort();
    stream?.getTracks().forEach(track => track.stop());
    clearRemoteAudio();
    speaker.close();
    void context.close().catch(() => {});
    doc.removeEventListener('visibilitychange', hidden);
    win.removeEventListener('offline', offline);
    win.removeEventListener('pagehide', leave);
    mic.call(false);
    update({phase: 'ended', ended: true, notice});
  }
  doc.addEventListener('visibilitychange', hidden);
  win.addEventListener('offline', offline);
  win.addEventListener('pagehide', leave);
  mic.call(true);
  update({});
  (async () => {
    const captured = await media.getUserMedia({
      audio: {echoCancellation: true, noiseSuppression: true, channelCount: 1}
    });
    if (abort.signal.aborted) {
      captured.getTracks().forEach(track => track.stop());
      return;
    }
    stream = captured;
    // The server supplies one settings snapshot before the SDP answer. Keep
    // capture off the wire until those settings have been applied.
    for (const track of stream.getAudioTracks()) track.enabled = false;
    await connect({
      route: 'voice/gpt',
      stream,
      signal: abort.signal,
      onTrack(track) {
        if (abort.signal.aborted) { track.stop(); return; }
        if (remoteTrack === track) return;
        clearRemoteAudio();
        remoteTrack = track;
        const received = new MediaStream([track]);
        decoder = new AudioElement();
        // A playing element activates WebRTC decoding. Mute its own output so only the shared gain is audible.
        decoder.muted = true;
        decoder.autoplay = true;
        decoder.srcObject = received;
        doc.body.appendChild(decoder);
        const playingDecoder = decoder;
        void decoder.play().catch(() => {
          if (decoder === playingDecoder) hangUp('無法播放 GPT 秘書的語音。');
        });
        remoteSource = context.createMediaStreamSource(received);
        remoteSource.connect(speaker.input);
      },
      async onEvent(event) {
        if (abort.signal.aborted) return;
        if (event.type === 'settings') {
          const {settings, voice} = event;
          await Promise.all(stream.getAudioTracks().map(track => track.applyConstraints({
            echoCancellation: settings.echoCancellation,
            noiseSuppression: settings.noiseSuppression,
            autoGainControl: settings.autoGainControl
          }))).catch(() => { throw Error('無法套用麥克風收音設定，通話已結束。請檢查裝置與瀏覽器的麥克風支援。'); });
          if (abort.signal.aborted) return;
          update({settings, voice});
          for (const track of stream.getAudioTracks()) track.enabled = !view.muted;
        }
        if (event.type === 'ready') update({phase: 'listening'});
        if (event.type === 'error') hangUp(event.message);
        if (event.type === 'relay' && event.result?.status)
          update({
            lastSend: {
              title: event.result.title,
              text: event.result.sentText,
              status: event.result.result ?? event.result.message,
              duplicate: event.result.duplicate
            }
          });
      },
      onRemoteEvent(event) {
        if (abort.signal.aborted) return;
        if (event.type === 'turn.created') update({phase: event.turn?.role === 'assistant' ? 'speaking' : 'listening'});
        if (event.type === 'turn.done' && event.turn?.role === 'assistant') update({phase: 'listening'});
      }
    });
  })().catch(error =>
    hangUp(/\p{Script=Han}/u.test(error.message) ? error.message : '無法啟動或維持 GPT 語音，請檢查麥克風權限與連線。')
  );
  return {
    hangUp: leave,
    setVolume(level) {
      if (abort.signal.aborted || !speaker.gain) return;
      speaker.gain.gain.setTargetAtTime(level, context.currentTime, 0.03);
      update({volume: level});
    },
    setMuted(on) {
      if (abort.signal.aborted) return;
      for (const track of stream?.getAudioTracks() ?? []) track.enabled = !!view.settings && !on;
      update({muted: on});
    }
  };
}
