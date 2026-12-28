import React, {useState} from 'react';
import {Modal, api, remoteClient} from './app-common.jsx';
import {nativeCores, visibleProviders} from '../shared/components.mjs';
import './component-picker.css';

const groups = [
  [
    'AI 核心',
    '選你要用來聊天與工作的 AI。',
    [
      ['codex', 'Codex', '使用 ChatGPT 訂閱的 GPT 模型。', '在帳號與核心下載 Codex，重開 K 後登入 ChatGPT。'],
      ['claude', 'Claude Code', '使用 Claude 訂閱的模型。', '在帳號與核心下載 Claude Code，重開 K 後登入 Claude。'],
      [
        'gemini',
        'Gemini（Antigravity）',
        '使用 Google 帳號的 Gemini 模型。',
        '在帳號與核心下載 Antigravity，重開 K 後登入 Google。'
      ],
      ['grok', 'Grok Build', '使用 Grok 訂閱的模型。', '在帳號與核心下載 Grok Build，重開 K 後登入 Grok。'],
      [
        'deepseek',
        'DeepSeek Harness',
        '使用 DeepSeek API，依用量付費。',
        '先安裝 7-Zip，再下載核心。在 API 連線設定自己的 DeepSeek 金鑰。'
      ]
    ]
  ],
  [
    '自架模型',
    '用自己的電腦或 Colab 跑模型。',
    [
      [
        'gemma',
        '本機模型',
        '在這台電腦上執行自己的模型。',
        '需要 Codex 官方程式，不必登入 GPT。將模型位置寫入私有狀態的 .runtime/gemma-main.json，再重新開啟 K。'
      ],
      [
        'colab',
        'Colab 雲端模型',
        '用自己的 Google Colab 執行模型，會用掉運算單元。',
        '需要 Codex 官方程式、自己的 Google 授權及運算單元。請依自架模型說明完成設定。'
      ]
    ]
  ],
  [
    '語音',
    '用說的輸入，或和秘書通話。',
    [
      [
        'dictation',
        '聽寫',
        '把說的話轉成文字草稿。',
        '選 Codex 並登入自己的訂閱，可在「設定 → 聽寫」選 GPT 辨識。要在本機辨識，可依安裝說明設定 Windows 繁中語音辨識、Qwen3-ASR 臺灣版或 Whisper。'
      ],
      [
        'gptSecretary',
        'GPT 秘書',
        '用自己的 Codex 訂閱通話，與艾瑪共用秘書室紀錄及筆記。',
        '登入 Codex，在秘書室選擇語音。通話內容、共用紀錄及讀取的資料會送往 OpenAI。'
      ],
      [
        'emma',
        '語音秘書艾瑪',
        '通話聊天、唯讀查看聊天室與工作區文字檔、轉達訊息和記事。',
        '在 API 連線設定自己的 Gemini Live 金鑰。通話需要麥克風，依用量付費。語音、共用紀錄及讀取的資料會送往 Google。Google 搜尋與工作區以外的唯讀資料夾預設關閉，可寫入私有狀態的 .runtime/voice-emma.json 開啟。'
      ],
      [
        'voiceControl',
        '語音更正與喊停',
        '通話時，可以請秘書更正或停止指定聊天室正在做的工作。已執行的動作無法撤回。',
        '先說明聊天室和當次工作，聽完秘書複述再確認。部分核心不支援即時更正。'
      ]
    ]
  ],
  [
    '操作這台電腦',
    '讓 AI 操作網頁或桌面程式。',
    [
      [
        'external',
        '外接助理（Muse／MCP）',
        '配對後可讀取聊天室與工作區文字檔。轉達、開房須另外授權。',
        '請依 docs/external-assistants.md 在電腦配對，重新開啟 K 後可在設定查看或移除連結。'
      ],
      [
        'browser',
        'K 專用瀏覽器',
        '讓 AI 在專用 Chrome 操作網頁。',
        '離開 K 後執行 .\\scripts\\Setup-K-Browser.ps1。需要無痕模式時，在 Chrome 擴充功能頁允許無痕操作。'
      ],
      [
        'desktop',
        'Windows 桌面控制',
        '讓 AI 使用你的滑鼠、鍵盤和前景視窗。',
        '安裝 Windows-MCP，將執行檔路徑寫入私有狀態的 .runtime/desktop-control.json 的 executable。只有完整存取的聊天室能使用。'
      ]
    ]
  ],
  [
    '外部服務',
    '連接自己的付費或授權服務。',
    [
      ['api', 'API 諮詢模型', '讓其他模型參與討論或提供意見，依用量付費。', '在 API 連線新增自己的服務與金鑰。'],
      [
        'google',
        'Google 商家',
        '讀取自己的商家據點、評論和貼文。',
        '將相容用戶端的資料夾寫入私有狀態的 .runtime/google-ops.json 的 directory，並選擇該資料夾或其上一層作為工作區。'
      ]
    ]
  ],
  [
    '手機',
    '從手機連回這台電腦。',
    [
      [
        'remote',
        '手機遠端',
        '用手機瀏覽器開啟 K。',
        '用 scripts/configure-remote.mjs 建立設定，再以 Tailscale Serve 連線。完整離開並重開 K 後生效。'
      ],
      [
        'android',
        'Android App',
        '同一個 App 可在手機工作，或連回電腦接收通知和回到聊天室。',
        '依 README 的「手機 K」用自己的網址及簽章建置。連回電腦需設定手機遠端，在手機工作則要另設 Termux 與核心。'
      ]
    ]
  ]
];
const rows = groups.flatMap(([, , items]) => items);
export const componentNames = Object.fromEntries(rows);
const billable = ['deepseek', 'emma', 'api'];
export function ComponentPicker({selection, firstRun, readError, onSaved, onSettings, onClose}) {
  const [chosen, setChosen] = useState(selection ?? []);
  const [step, setStep] = useState(1);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const has = id => chosen.includes(id);
  const toggle = id => {
    setChosen(previous => {
      const next = new Set(previous);
      if (next.delete(id)) {
        if (id === 'remote') next.delete('android');
        if (id === 'codex') next.delete('gptSecretary');
        if (!next.has('gptSecretary') && !next.has('emma')) next.delete('voiceControl');
      } else {
        next.add(id);
        if (id === 'android') next.add('remote');
        if (id === 'gptSecretary') next.add('codex');
      }
      return [...next];
    });
  };
  const save = async () => {
    setSaving(true);
    setError('');
    try {
      const result = await api('components', {components: chosen});
      onSaved(result.components);
      if (firstRun && chosen.length) setStep(2);
      else onClose();
    } catch (cause) {
      setError(cause.message || '無法儲存選擇，請再試一次。');
    } finally {
      setSaving(false);
    }
  };
  return (
    <Modal
      title={step === 2 ? '完成設定' : firstRun ? '選擇要用的功能' : '元件'}
      onClose={onClose}
      className="component-picker"
    >
      {step === 1 ? (
        <>
          <p className="modal-description">
            {firstRun
              ? '只會顯示你選的項目，之後可在「設定」更改。'
              : '選擇 K 要顯示的功能。取消選取會保留登入、設定和聊天室。'}
          </p>
          {groups.map(([title, hint, items]) => (
            <fieldset key={title} disabled={saving || !!readError}>
              <legend>{title}</legend>
              <p>{hint}</p>
              <div className="component-grid">
                {items.map(([id, name, description]) => (
                  <label key={id}>
                    <input type="checkbox" disabled={id === 'voiceControl' && !has('emma') && !has('gptSecretary')} checked={has(id)} onChange={() => toggle(id)} aria-label={name} />
                    <span>
                      <strong>{name}</strong>
                      <small>{id === 'voiceControl' && !has('emma') && !has('gptSecretary') ? '先選擇 GPT 秘書或語音秘書艾瑪，才能開啟這個功能。' : description}</small>
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
          ))}
          {has('gptSecretary') && <p>GPT 秘書需要 Codex，已一併選取。</p>}
          {has('android') && <p>Android App 需要手機遠端，已一併選取。</p>}
          {!visibleProviders(has).length && <p>還沒選 AI，可以先看看，暫時不能開始聊天。</p>}
          {billable.some(has) && <p>API 費用由你的帳戶支付。</p>}
          {visibleProviders(id => selection?.includes(id)).some(id => !visibleProviders(has).includes(id)) && (
            <p>取消的 AI 仍保留舊聊天室，可以繼續使用。</p>
          )}
          {['browser', 'desktop', 'google', 'colab'].some(id => selection?.includes(id) && !has(id)) && (
            <p>已開啟的連線不受影響，下次連線起停用。</p>
          )}
          {selection?.includes('remote') && !has('remote') && <p>這不會關閉遠端入口。關閉方式請看安裝說明。</p>}
          {error || readError ? <p role="alert">{error || readError}</p> : null}
          <div className="modal-actions">
            <span aria-live="polite">已選 {chosen.length} 項</span>
            <button disabled={saving} onClick={onClose}>
              {firstRun ? '稍後再選' : '取消'}
            </button>
            <button className="primary" disabled={saving || !!readError} onClick={save}>
              {firstRun ? '下一步' : '儲存'}
            </button>
          </div>
        </>
      ) : (
        <>
          <p className="modal-description">選擇已儲存。可以現在設定，也可以稍後再做。</p>
          {rows
            .filter(([id]) => has(id))
            .map(([id, name, , instructions]) => (
              <section className="component-next" key={id}>
                <h3>{name}</h3>
                <p>{instructions}</p>
                {(nativeCores.includes(id) || ['api', 'emma', 'gemma', 'colab'].includes(id)) && (
                  <button onClick={onSettings}>{['emma', 'api'].includes(id) ? '設定金鑰' : '前往設定'}</button>
                )}
              </section>
            ))}
          {remoteClient && <p>核心下載與金鑰請在電腦設定。</p>}
          <div className="modal-actions">
            <button onClick={() => setStep(1)}>回上一步</button>
            <button className="primary" onClick={onClose}>
              開始使用
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}
