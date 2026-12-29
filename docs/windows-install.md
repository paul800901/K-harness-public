# 在 Windows 安裝 K HARNESS

準備 Git for Windows 和 Node.js 22.19 以上（含 npm）。一般聊天可使用 Windows 電腦的內建顯示晶片。

1. 在你想存放程式的資料夾開啟 PowerShell，依序執行以下兩行。

   ```powershell
   git clone https://github.com/paul800901/K-harness-public.git
   cd K-harness-public
   ```

2. 執行 `.\Setup-K.ps1`。安裝程式會下載此版本指定的相依套件、建置 Windows 桌面程式，並在本機執行測試。請保留該資料夾供後續更新使用。
3. 安裝完成後執行 `.\Start-K-Desktop.ps1`。第一次開啟時選取要用的元件，再到「設定 → 帳號與核心」，按該核心的「更新」取得官方程式。完全離開 K 再重新開啟。
4. 使用 Codex、Claude Code、Antigravity 或 Grok 時，在「設定」選該供應商登入，依官方畫面親自完成授權。使用 DeepSeek Harness 時，先安裝 7-Zip，再在「API 連線」設定你自己的 DeepSeek 金鑰，使用費用由該 API 帳戶支付。
5. 選擇自己的工作資料夾，開一個聊天室，選剛設定的核心，送出一句簡單的話。收到回覆就完成第一個核心的驗證。

若 Windows 顯示「系統已停用指令碼執行」，可在剛才的 Git 目錄以 `powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\Setup-K.ps1` 安裝，用同樣的參數執行 `.\Start-K-Desktop.ps1` 啟動。這個選項只作用於該次 PowerShell 程序。公司電腦若由群組原則管理，請依管理員提供的執行方式操作。

已有官方 Codex 或 Claude Windows 執行檔的人，可在執行安裝程式時選用 `-CodexExecutable` 或 `-ClaudeExecutable`，指定該執行檔的完整路徑。請勿將登入檔或金鑰放進原始碼目錄。

需要本機聽寫時，可在安裝時指定 [README 的聽寫選項](../README.md#本機聽寫)。其餘工作電腦依賴按你選擇的功能設定。安裝遇到錯誤時，保留畫面上的錯誤訊息供查詢；送給別人前先遮掉個人資料夾路徑。

## 更新已安裝的工作台

先結束進行中的工作，完全離開 K。若你使用這個儲存庫的公開主分支，在原安裝資料夾開啟 PowerShell，執行 `.\Update-K.ps1 -Ref origin/main`。要重現特定版本，可把 `origin/main` 換成完整的 Git 提交編號。更新程式會先取得版本、建置並測試。成功後執行 `.\Start-K-Desktop.ps1`。若需退回上一版，完全離開 K 後執行 `.\Update-K.ps1 -Rollback`。程式退版不還原對話。

**有使用 K 專用 Chrome 的人**，從舊版升級到這一版後，還要執行 `.\scripts\Setup-K-Browser.ps1`。到 K 專用 Chrome 的擴充功能頁重新載入「K 瀏覽器助手」，確認是 0.1.6 版。工作台與 Chrome 已載入的擴充功能是分開更新的。沒有啟用瀏覽器的人可略過。

工作台更新不會修改 Git 工作目錄裡的原始碼。若要從新原始碼建置手機 App，請先確認沒有未儲存的修改，沿用官方主分支時可執行 `git pull --ff-only`，再按照[手機 K 建置方式](../README.md#手機-k)操作。

## 如何核對這台電腦

| 功能 | 可以怎麼查 |
| --- | --- |
| 元件 | 在「設定 → 元件」更改選擇。工作區與聊天室共用這台電腦的選擇。 |
| 已選的 AI 核心 | 在「設定」查看個別核心是否已安裝、是否登入。用該核心開房收到回覆後，即可確認這個帳號能正常工作。 |
| 本機聽寫 | 在安裝位置的 `.local/runtime.json` 核對 `dictationProvider`。選 Qwen3-ASR 或 Whisper 時還需核對 `dictationPython` 指向自己的 python.exe，`dictationModel` 分別指向 Q8_0 檔案或 Whisper 模型資料夾。用麥克風說一句話並停止，確認草稿出現文字。 |
| GPT 聽寫 | 選取 Codex 與聽寫元件，完成自己的 Codex 官方訂閱登入，在「設定 → 聽寫」選 GPT 辨識。偏好存在 K 私有狀態的 `.runtime/dictation-provider`，與本機引擎設定分開。不需安裝 Python 或模型；用一句話測試並核對草稿後，才可確認此帳號能使用。錄音送往 OpenAI，用量依帳號。 |
| K 專用瀏覽器 | 在電腦上執行 `scripts/Setup-K-Browser.ps1` 設定自己的 Chrome；需要無痕操作時，在該擴充功能的詳細資料中勾選允許無痕模式。 |
| 桌面控制 | 使用者自行安裝 Windows-MCP，將其程式位置以 `executable` 寫入 K 私有狀態內的 `.runtime/desktop-control.json`。此工具只提供給具備完整存取權的主對話。若虛擬環境的 `Scripts` 內有 `windows-mcp.exe` 和同環境的 `python.exe`，且伺服器支援擴充，可在工具清單看到 `InsertText`。它只處理部分 Windows 原生 Edit、RichEdit 欄位。 |
| GPT 秘書 | 勾選 GPT 秘書與 Codex，完成訂閱登入。在秘書室選擇聲音並試說一句，核對通話紀錄。可用性依帳號與 Codex 版本。 |
| 秘書室 | 同時選取兩位秘書時，第一次先在「語音設定」選擇下一通。兩家共用秘書室筆記和近期紀錄，通話會將這些資料與共同偏好送往所選服務。可要求秘書覆述一則測試內容，確認逐字稿和語音。 |
| 外接助理 | 勾選後需要在電腦[配對](external-assistants.md)。預設只供本機讀取，依名稱在設定中核對及撤銷。 |
| 語音秘書艾瑪 | 從「設定」查看 Gemini Live API 連線，確認由哪個帳號計費；想測通話時再開啟麥克風。Google 搜尋與工作區以外的唯讀資料夾是選用設定，寫在 K 私有狀態內的 `.runtime/voice-emma.json`，例如 `{"googleSearch": true, "readFolders": [{"name": "桌面", "path": "C:\\Users\\Example\\Desktop"}]}`。範例中的 `Example` 請換成自己的 Windows 使用者資料夾。沒有這個檔案時不搜尋，只讀已登記的工作區。此設定只開放給艾瑪，GPT 秘書和外接助理都不能直接使用那些額外資料夾和搜尋。下一通電話生效；搜尋的支援與費用依你的 Gemini API 方案，Google 拒絕時通話會顯示錯誤，K 不會自動重試或改用其他計費。 |
| 自架模型 | 以 K 私有狀態內的 `.runtime/gemma-main.json` 設定自己的模型。未設定的本機模型不會列在選單。 |

K 桌面啟動器使用的 `K_CANDIDATE_ROOT` 是本次安裝的執行目錄；表中的「K 私有狀態」位於其中的 `vault/private-state`。設定是否存在可以檢查，完整金鑰或權杖不需要貼給 AI。

### 手機遠端連線

兩台裝置須加入自己的 Tailscale 私人網路，使用 Tailscale Serve 將專用 HTTPS 網址連到 `http://127.0.0.1:47832`。請勿使用 Funnel。以下以預設安裝位置為例，將網址和登入名稱換成自己的資料，網址結尾不加斜線。只需在第一次開啟遠端入口時執行。

```powershell
$state = (Resolve-Path .\.runtime\workbench\vault\private-state).Path
node scripts/configure-remote.mjs --root "$state" --origin "https://your-host.tailnet-name.ts.net" --login "you@example.com"
```

請妥善保存只顯示一次的存取金鑰，不要貼進聊天室或提交到 Git。完全離開再重新啟動 K 後，用手機登入。元件選擇與手機遠端授權分開保存。要撤銷已設定的遠端入口，可在安裝目錄執行 `node scripts/configure-remote.mjs --root "私有狀態完整路徑" --revoke`。

## 本機聽寫進階設定

先完成 [README 的本機聽寫設定](../README.md#本機聽寫)。只選 Windows 或 GPT 辨識可以跳過以下步驟。

### Qwen3-ASR 下載與加速

- `-DownloadQwen` 只在指定 `-DictationProvider qwen` 時可用。下載位置是安裝資料夾下的 `.local\models\Qwen3-ASR-1.7B-zh-TW-Q8_0.gguf`。安裝程式會先檢查既有檔案，相符就重用。檔案不符時請另行取得正確版本，用 `-DictationModel` 指定完整檔案路徑。
- 版本固定在 [模型檔案清單](https://huggingface.co/Maxkuo/Qwen3-ASR-1.7B-zh-TW-GGUF/tree/f8c9aef94329e30f6c408a6d5c9255d83367a406) 的 Q8_0，大小 2,185,031,008 位元組，SHA-256 為 `86376ba5f4d1ca8c9be23da31c9fd1c0f7ee2c2d8e3a74fe2e764d76a6aced80`。
- 只用 CPU 即可聽寫。若電腦支援 NVIDIA CUDA 12，可在完全離開 K 後，從原儲存庫資料夾執行下列選用指令，安裝 [transcribe.cpp 0.6.0 的加速套件](https://github.com/handy-computer/transcribe.cpp/releases/tag/v0.6.0)及其相依程式庫。這會額外下載檔案。重新開啟 K 後，若顯示記憶體可用量低於 3,000 MiB、三次取樣有兩次使用率達 70%、另一個聽寫工作正在使用顯卡或無法載入 CUDA，會以同一個 Q8 模型使用 CPU。

```powershell
.\.local\asr\Scripts\python.exe -m pip install "https://github.com/handy-computer/transcribe.cpp/releases/download/v0.6.0/transcribe_cpp_native_cu12-0.6.0-py3-none-win_amd64.whl#sha256=7dc835d3bc2225746e726c6b5b9e71158e86276e80ee2fee93019363e07b7bbc"
```

### 自訂詞彙

Qwen3-ASR 與 Whisper 內建少量通用名稱，包括 K HARNESS。要加入自己的常用詞，可在儲存庫內建立 `.local\words\config\asr_replacements.json`，用 UTF-8 儲存。範例中的 `hotwords` 提醒模型可能聽到哪些詞，`replacements` 會直接取代辨識結果中的每個相符字串，建議先只試提示詞。

```json
{
  "hotwords": ["星光書店", "News Reader"],
  "replacements": [{"from": "星光書電", "to": "星光書店"}]
}
```

完全離開 K 後，從儲存庫的 PowerShell 視窗執行下列兩行。這次啟動會讀取指定資料夾的詞彙，下次要使用時同樣從這裡啟動。這份私人檔案放在 Git 忽略的資料夾中。請勿把真實姓名、客戶資料或私用詞庫加入公開版本。

```powershell
$env:K_DICTATION_VOCABULARY_ROOT = (Resolve-Path .\.local\words).Path
.\Start-K-Desktop.ps1
```

## 核心相容性與更新

設定頁的核心更新會保留可用的上一版，並說明「目前執行」與「下次啟動」的版本。K 會略過已實測有問題的版本；公開程式目前內建 Antigravity 1.5.17 的略過紀錄，因為該版在工作區寫入權限下仍可寫入工作區外。這筆紀錄隨公開版提供，新安裝也生效。使用者可在核心存放目錄的 `withheld-cores.json` 追加自己的測試紀錄，格式例如 `{"gemini":{"1.5.17":"權限檢查未通過"}}`；沒有這個檔案也會保留內建紀錄。

Antigravity 新版下載完成後，先請自己的 AI 在本機以該執行檔跑 `scripts/antigravity-permission-probe.mjs --run`，確認權限測試結果再完全離開 K 並重新開啟。測試用 `K_GEMINI_EXECUTABLE` 指定要驗證的執行檔，使用自己的官方登入與訂閱額度，會建立測試用假檔案。未帶 `--run` 只顯示說明。測試失敗時保留證據與原版本，不能把套件下載成功當成權限驗證通過。

目前這支獨立驗證程式指定的型號為 `gemini-3.8-flash-low`。若你的官方模型清單未列出該型號，就無法用這支程式完成驗證。請保留已驗證的核心版本。

若官方當時提供的最新版在略過名單中，K 不會下載它；沒有舊核心的新安裝需等相容版本，或由自己的 AI 協助核對官方可取得且已通過測試的版本。K 不會因此自動換核心、帳號或計費。Grok 與 DeepSeek 的既有原生對話綁定原工作目錄，移到不同實體目錄時需開新聊天室。

離線聽寫的語音分段已在 faster-whisper 1.2.1 上測試。自己的 Python 環境須支援 `VadOptions` 與 `collect_chunks(..., max_duration=...)`；使用不同版本時，請先執行聽寫測試並實際試說一句，再確認辨識是否適合自己的麥克風與電腦。

Grok 的原生啟動須支援 `agent --no-leader stdio`，已以 Grok 1.0.92 的官方執行檔確認參數。較早版本的最低相容版號尚未確認；若顯示不支援該參數，請先從設定頁更新 Grok 核心並重新開啟 K。
