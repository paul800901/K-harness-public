// Measure the whole isolated tab: a meter on the volume gain alone misses audio played by a second element.
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {launchProbeBrowser} from './ui-probe.mjs';

const title = 'K GPT secretary playback probe';
const browser = await launchProbeBrowser({
  args: ['--autoplay-policy=no-user-gesture-required', `--auto-select-tab-capture-source-by-title=${title}`],
  ignoreDefaultArgs: ['--mute-audio']
});
try {
  const page = await browser.newPage();
  await page.route('http://127.0.0.1/**', route => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === '/') return route.fulfill({contentType: 'text/html', body: `<title>${title}</title>`});
    if (['/gpt-voice.mjs', '/voice-call.mjs', '/gpt-dictation-connection.mjs'].includes(pathname))
      return route.fulfill({
        contentType: 'text/javascript',
        path: fileURLToPath(new URL('../frontend' + pathname, import.meta.url))
      });
    return route.abort();
  });
  await page.goto('http://127.0.0.1/');
  const levels = await page.evaluate(async () => {
    const {startGptSecretary} = await import('/gpt-voice.mjs');
    const capture = await navigator.mediaDevices.getDisplayMedia({
      video: true, audio: {suppressLocalAudioPlayback: true}, preferCurrentTab: true, selfBrowserSurface: 'include'
    });
    if (!capture.getAudioTracks().length) throw Error('The test tab has no audio capture track.');
    const context = new AudioContext();
    await context.resume();
    const analyser = context.createAnalyser();
    context.createMediaStreamSource(capture).connect(analyser);
    const tone = context.createOscillator(), amplitude = context.createGain();
    const toneStream = context.createMediaStreamDestination();
    tone.frequency.value = 733;
    amplitude.gain.value = 0.08;
    tone.connect(amplitude).connect(toneStream);
    tone.start();

    // Send only the synthetic tone over a local WebRTC pair. The injected microphone is silent.
    const sender = new RTCPeerConnection(), receiver = new RTCPeerConnection();
    sender.onicecandidate = ({candidate}) => candidate && receiver.addIceCandidate(candidate);
    receiver.onicecandidate = ({candidate}) => candidate && sender.addIceCandidate(candidate);
    const received = new Promise(resolve => { receiver.ontrack = event => resolve(event.track); });
    sender.addTrack(toneStream.stream.getAudioTracks()[0], toneStream.stream);
    await sender.setLocalDescription(await sender.createOffer());
    await receiver.setRemoteDescription(sender.localDescription);
    await receiver.setLocalDescription(await receiver.createAnswer());
    await sender.setRemoteDescription(receiver.localDescription);
    const track = await received, late = track.clone();
    const connected = Promise.withResolvers();
    const call = startGptSecretary({
      mic: {call() {}}, onUpdate() {},
      media: {getUserMedia: async () => context.createMediaStreamDestination().stream},
      connect: async options => { options.onTrack(track); connected.resolve(options); }
    });
    const callbacks = await connected.promise;
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const samples = new Float32Array(analyser.fftSize);
    async function rms() {
      await wait(700); // Let the previous level drain from the tab-capture pipeline.
      let energy = 0;
      for (let i = 0; i < 10; i++) {
        analyser.getFloatTimeDomainData(samples);
        for (const sample of samples) energy += sample * sample;
        await wait(50);
      }
      return Math.sqrt(energy / (10 * samples.length));
    }
    const full = await rms();
    call.setVolume(0);
    const zero = await rms();
    call.setVolume(1);
    const restored = await rms();
    call.hangUp();
    callbacks.onTrack(late);
    const afterHangup = await rms(), elementsAfterHangup = document.querySelectorAll('audio').length;
    late.stop();
    sender.close();
    receiver.close();
    tone.stop();
    capture.getTracks().forEach(t => t.stop());
    await context.close();
    return {full, zero, restored, afterHangup, elementsAfterHangup};
  });
  console.log(JSON.stringify(levels));
  assert(levels.full > 0.001, 'GPT speech should be audible at full volume');
  assert(levels.zero < 0.00001, 'setting volume to zero must silence the entire tab');
  assert(levels.restored > 0.001, 'restoring volume must make the remote track audible again');
  assert(levels.afterHangup < 0.00001, 'hangup must stay silent even after a late track arrives');
  assert.equal(levels.elementsAfterHangup, 0, 'a late track must not recreate the decoder');
} finally {
  await browser.close();
}
