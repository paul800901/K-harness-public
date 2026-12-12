import React, {useEffect, useState} from 'react';
import {Minus, Plus} from 'lucide-react';
import {api, Modal} from './app-common.jsx';
import {initialVoiceVolume, VOLUMES} from './voice-call.jsx';
import {SECRETARY_NAME} from '../shared/voice-secretary-name.mjs';

const THINKING = {minimal: '最快', low: '低', medium: '中', high: '高'};
const PACE = {slow: '稍慢', normal: '一般', fast: '稍快'};
const DELIVERY = {steady: '維持一致', natural: '自然表達'};
const voiceDetails = v => {
  const gender = {female: '女聲', male: '男聲', neutral: '中性', unspecified: '未標示'}[String(v?.gender).toLowerCase()] ?? '未標示性別';
  const accent = /^(cmn|zh)-TW$/i.test(v?.language_code ?? '') ? '臺灣華語'
    : /^(cmn|zh)-CN$/i.test(v?.language_code ?? '') ? '中國華語'
    : ({Mandarin: '華語', American: '美國口音', 'General American': '美國口音（可說多國語言）', 'American English': '美國英語', British: '英國口音'}[v?.accent] ?? (v?.accent ? '其他口音' : '未標示口音'));
  return `${gender} · ${accent}`;
};

export function VoiceSettingsDialog({online, call, onClose}) {
  const [gemini, setGemini] = useState(null), [gpt, setGpt] = useState(null);
  const [loading, setLoading] = useState({gemini: true, gpt: !!call.available});
  const [errors, setErrors] = useState({}), [busy, setBusy] = useState(false), [status, setStatus] = useState('');
  const [volumes, setVolumes] = useState(() => ({gemini: initialVoiceVolume('gemini'), gpt: initialVoiceVolume('gpt')}));
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let active = true;
    for (const [provider, route, setData] of [['gemini', 'voice/voices', setGemini], ['gpt', 'voice/gpt/settings', setGpt]]) {
      if (provider === 'gpt' ? !call.available : !call.emmaEnabled) continue;
      setLoading(s => ({...s, [provider]: true}));
      api(route).then(data => {
        if (active) { setData(data); setErrors(s => ({...s, [provider]: ''})); }
      }, error => active && setErrors(s => ({...s, [provider]: error.message})))
        .finally(() => active && setLoading(s => ({...s, [provider]: false})));
    }
    return () => { active = false; };
  }, [reload, call.available, call.emmaEnabled]);
  useEffect(() => {
    if (!status) return;
    const timer = setTimeout(() => setStatus(''), 2500);
    return () => clearTimeout(timer);
  }, [status]);
  const save = async (route, body, done = () => {}) => {
    setBusy(true); setErrors(s => ({...s, save: ''})); setStatus('');
    try { const result = await api(route, body); done(result); setStatus('已儲存，下一通生效'); }
    catch (error) { setErrors(s => ({...s, save: error.message})); }
    finally { setBusy(false); }
  };
  const saveGpt = patch => save('voice/gpt/settings', patch, ({settings}) => setGpt(s => ({...s, settings})));
  const volumeControl = (provider, name) => <div className="voice-setting-volume">
    <span>起始音量（這台裝置）</span>
    <div className="voice-call-volume" role="group" aria-label={`${name}起始音量`}>
      {[-1, 1].map(direction => <React.Fragment key={direction}>
        {direction === 1 && <span>{Math.round(volumes[provider] * 100)}%</span>}
        <button type="button" aria-label={`${name}${direction < 0 ? '降低' : '提高'}起始音量`}
          disabled={direction < 0 ? volumes[provider] <= VOLUMES[0] : volumes[provider] >= VOLUMES.at(-1)}
          onClick={() => {
            const value = VOLUMES[VOLUMES.indexOf(volumes[provider]) + direction];
            try {
              localStorage.setItem('k-voice-volume-' + provider, String(value));
              setVolumes(s => ({...s, [provider]: value})); setStatus('已儲存，下一通生效');
            } catch { setErrors(s => ({...s, save: '這台裝置無法儲存音量設定。'})); }
          }}>{direction < 0 ? <Minus size={16} /> : <Plus size={16} />}</button>
      </React.Fragment>)}
    </div>
    <small>每通從這個音量開始；通話中調整只影響當通。</small>
    {volumes[provider] > 1 && <small>超過 100% 會放大聲音，外放時可能較容易被麥克風收回。</small>}
  </div>;
  const heading = (provider, name, subtitle) => <>
    <label className="voice-provider-heading">
      <input type="radio" name="voice-provider" aria-label={name} checked={call.provider === provider}
        disabled={!online || busy || (provider === 'gpt' && !call.available)}
        onChange={() => save('voice/provider', {provider})} />
      <strong>{name}</strong><small>{call.provider === provider ? '下一通使用' : '下一通不使用'}</small>
    </label>
    <p className="voice-provider-billing">{subtitle}</p>
  </>;
  const loadStatus = provider => <>
    {loading[provider] && <p className="secretary-notes-help" role="status">正在讀取聲音清單…</p>}
    {(errors[provider] || (provider === 'gpt' ? gpt?.error : gemini?.error)) && <div className="schedule-error-alert" role="alert">
      {errors[provider] || (provider === 'gpt' ? gpt?.error : gemini?.error)}
      <button type="button" className="voice-reload" disabled={!online || loading[provider] || busy} onClick={() => setReload(r => r + 1)}>重新讀取</button>
    </div>}
  </>;
  const disabled = busy || !online;
  const gptDisabled = disabled || loading.gpt;
  const selected = gemini?.voices?.find(v => v.id === gemini.current);
  const settings = gpt?.settings;
  const stale = settings?.voice && !gpt.voices.some(v => v.id === settings.voice);
  return <Modal className="secretary-voice-dialog" title="語音設定" onClose={onClose}>
    <p className={call.active ? 'voice-call-notice' : 'secretary-notes-help'}>{call.active
      ? '通話中：這裡的修改從下一通開始，不會改變這一通。'
      : '這裡的設定從下一通電話開始生效。通話中可直接調音量與靜音。'}</p>
    {!online && <p className="secretary-notes-help">離線中，只能調整這台裝置的起始音量。</p>}
    {errors.save && <p className="schedule-error-alert" role="alert">{errors.save}</p>}
    <div className="voice-settings-status" role="status">{busy ? '儲存中…' : status}</div>
    <div className="voice-provider-list" role="radiogroup" aria-label="下次通話的語音秘書">
      {call.emmaEnabled && <section className={`voice-provider-card${call.provider === 'gemini' ? ' selected' : ''}`}>
        {heading('gemini', `Gemini ${SECRETARY_NAME}`, 'Gemini API 依用量計費。語音、共用紀錄及讀取的資料會送往 Google。')}
        {loadStatus('gemini')}
        {gemini && <>
          <label>聲音<select aria-label={`${SECRETARY_NAME}的聲音`} value={gemini.current} disabled={disabled || loading.gemini}
            onChange={e => { const name = e.target.value; void save('voice/voice', {name}, () => setGemini(s => ({...s, current: name}))); }}>
            {gemini.voices.map(v => <option key={v.id} value={v.id}>{v.display_name || v.id} · {voiceDetails(v)}</option>)}
          </select></label>
          {selected?.description && <p className="secretary-voice-description">{selected.description}</p>}
          {gemini.fallback && !gemini.error && <p className="secretary-notes-help">未查到華語聲音，列出經典聲音。</p>}
        </>}
        {volumeControl('gemini', SECRETARY_NAME)}
        {gemini && <details className="voice-advanced"><summary>進階 · 思考：{THINKING[gemini.thinking]}</summary>
          <label>思考程度<select aria-label={`${SECRETARY_NAME}的思考程度`} value={gemini.thinking} disabled={disabled || loading.gemini}
            onChange={e => { const level = e.target.value; void save('voice/thinking', {level}, () => setGemini(s => ({...s, thinking: level}))); }}>
            {gemini.thinkingLevels.map(level => <option key={level} value={level}>{THINKING[level]}</option>)}
          </select></label><p className="secretary-notes-help">想得越多回話越慢、費用較高。</p>
        </details>}
      </section>}
      {call.gptEnabled && <section className={`voice-provider-card${call.provider === 'gpt' ? ' selected' : ''}`}>
        {heading('gpt', 'GPT 秘書', '使用 Codex 訂閱。語音、共用紀錄及讀取的資料會送往 OpenAI。')}
        {!call.available ? <p className="secretary-notes-help">GPT 元件尚未接通，請先在設定中啟用 Codex。</p> : <>
          {loadStatus('gpt')}
          {settings && <>
            <label>聲音<select aria-label="GPT 秘書的聲音" value={settings.voice ?? ''} disabled={disabled || loading.gpt || !!gpt.error || !!errors.gpt}
              onChange={e => saveGpt({voice: e.target.value || null})}>
              <option value="">原生預設{gpt.defaultVoice ? `（${gpt.voices.find(v => v.id === gpt.defaultVoice)?.name ?? gpt.defaultVoice}）` : '（待確認）'}</option>
              {stale && <option value={settings.voice}>{settings.voice}{gpt.error || errors.gpt ? '（目前保存，清單待確認）' : '（目前保存，已不在最新清單）'}</option>}
              {gpt.voices.map(v => <option key={v.id} value={v.id}>{v.name}</option>)}
            </select></label>
            {stale && !gpt.error && <p className="schedule-error-alert" role="alert">這個聲音已不在最新清單，請重新選擇；K 不會自動換成其他聲音。</p>}
            <p className="secretary-notes-help">每通固定送出同一個音色設定；實際語氣與音色仍可能隨生成內容變化。</p>
          </>}
          {volumeControl('gpt', 'GPT 秘書')}
          {settings && <details className="voice-advanced"><summary>進階 · {DELIVERY[settings.delivery]} · 語速{PACE[settings.pace]}</summary>
            <h3>說話偏好</h3><p className="secretary-notes-help">以下是給模型的語音指示，並非精確調速或音色穩定保證。</p>
            <label>語速<select aria-label="GPT 語速偏好" value={settings.pace} disabled={gptDisabled} onChange={e => saveGpt({pace: e.target.value})}>
              {Object.entries(PACE).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select></label>
            <label>表達方式<select aria-label="GPT 表達方式" value={settings.delivery} disabled={gptDisabled} onChange={e => saveGpt({delivery: e.target.value})}>
              {Object.entries(DELIVERY).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select></label><p className="secretary-notes-help">「維持一致」會要求沿用同一說話風格，避免模仿不同角色。</p>
            <label>等待工具時簡短應聲<select aria-label="GPT 等待工具時簡短應聲" value={String(settings.acknowledgement)} disabled={gptDisabled}
              onChange={e => saveGpt({acknowledgement: JSON.parse(e.target.value)})}>
              <option value="null">原生預設</option><option value="true">開啟</option><option value="false">關閉</option>
            </select></label><p className="secretary-notes-help">控制查資料等工具處理期間的簡短回應，不影響正式回答。</p>
            <h3>麥克風收音處理</h3><p className="secretary-notes-help">影響你傳給秘書的聲音，不會改變秘書音色。實際支援依手機與瀏覽器。</p>
            {[
              ['echoCancellation', '回音消除', '降低外放聲音被麥克風收回，外放時建議開啟。'],
              ['noiseSuppression', '背景雜音抑制', '減少麥克風收到的環境雜音。'],
              ['autoGainControl', '麥克風自動音量', '自動調整你的收音音量；收音忽大忽小時可關閉比較。']
            ].map(([key, label, help]) => <label className="voice-setting-switch" key={key}>
              <span>{label}<small>{help}</small></span><input type="checkbox" aria-label={label} checked={settings[key]} disabled={gptDisabled} onChange={e => saveGpt({[key]: e.target.checked})} />
            </label>)}
          </details>}
        </>}
      </section>}
    </div>
  </Modal>;
}
