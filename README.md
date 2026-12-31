# K HARNESS｜五核心開源 AI 通用工作台

**主要作者**　GPT、Gemini、Claude

**構想與協助開發**　[paul800901](https://github.com/paul800901)

**繁體中文** · [English guide](README.en.md) · [功能對照表](docs/features.md) · [更新紀錄](docs/release-20261229.md)

想做一套自己的 AI 工作台，可以從 K 開始。K 已經把五種 AI 核心接到同一個 Windows 視窗，也做好了專案、對話、附件、排程和背景工作的管理。你可以直接用，也可以複製原始碼，**換掉 K 的名稱和圖示，保留需要的功能，再加上自己的工作流程**。

這裡的「核心」是各家提供的 AI 執行程式。「Harness」則是把這些程式、你選的工作資料夾和工具接在一起的工作台。各核心仍使用自己的帳號、模型、對話紀錄和權限。

**只有 Gemini 也能用。** 第一次只勾 Gemini，用自己的 Google 帳號登入 Antigravity，就能在專案裡開對話。日後想請別家 AI 複查，再開啟另一個核心。也可以一直只用 Gemini。一般聊天不需要 NVIDIA 顯示卡。

| 想使用的 AI | K 連接的核心 | 你要準備的項目 |
| --- | --- | --- |
| GPT | Codex CLI | 可使用 Codex 的 ChatGPT 帳號 |
| Claude | Claude Code | 可使用 Claude Code 的帳號 |
| Gemini | Antigravity CLI | 可使用 Antigravity 的 Google 帳號 |
| Grok | Grok Build | 支援該核心的 Grok 帳號 |
| DeepSeek | DeepSeek Harness | Windows x64、7-Zip 和自己的 DeepSeek API 金鑰，依用量計費 |

K 沒有附贈模型訂閱或額度。可以先看[第一次使用](#第一次使用)，或直接看[改成自己的工作台](#改成自己的工作台)、[聽寫與語言](#聽寫與語言)、[秘書室](#秘書室)、[手機 K](#手機-k)。已經安裝的人請看[更新步驟](docs/windows-install.md#更新已安裝的工作台)。

## 改成自己的工作台

例如你想做一套「採訪工作台」，可以沿用 K 的專案和搜尋，把每次訪談放在不同對話，加入錄音附件，再加上自己習慣的整理格式。原本的排程、背景工作和進度通知都可以繼續用。

名稱和圖示可以在自己的版本中自由更換。以下是直接修改原始碼的位置，沒有內建一鍵換品牌的按鈕。

| 想改的地方 | 從這裡開始 |
| --- | --- |
| 桌面側欄、視窗名稱和圖示 | [主畫面](frontend/main.jsx)、[網頁標題](frontend/index.html)、[桌面視窗](src/electron-workbench.mjs)，以及 [k-logo.jpg](frontend/assets/k-logo.jpg) 和 [k-logo.ico](frontend/assets/k-logo.ico) |
| 安裝到瀏覽器的名稱與圖示 | [網頁應用程式設定](frontend/public/manifest.webmanifest) 和 [圖示資料夾](frontend/public/icons) |
| Android 名稱與圖示 | [手機頁面](frontend/phone/main.jsx)、[App 名稱](android/res/values/strings.xml) 和 [啟動圖示](android/res/drawable-nodpi/k_icon.png) |

只改外觀時，請保留內部識別碼、資料路徑和授權聲明。安裝程式會讀取指定的 Git 版本，所以請先在自己的分支提交變更，再用 `.\Setup-K.ps1 -Ref HEAD` 建置。Android 需另行建置。分享修改版前請看[授權](#授權)。

## 第一次使用

在 Windows 安裝 Git for Windows 和 Node.js 22.19 以上版本（含 npm），開啟 PowerShell 依序執行。安裝程式需要 Git 版本紀錄，直接下載 ZIP 無法安裝。

```powershell
git clone https://github.com/paul800901/K-harness-public.git
cd K-harness-public
.\Setup-K.ps1
.\Start-K-Desktop.ps1
```

第一次開啟 K 時，先勾選想用的元件，再到「設定 → 帳號與核心」按所選核心的「更新」，取得官方程式。完全離開 K 再重新啟動，依官方畫面完成登入。選一個工作資料夾、開新對話，先送一句測試訊息，收到回覆就確認這個核心能用了。完整步驟和版本相容性見 [Windows 安裝說明](docs/windows-install.md)。

K 只顯示你選用的元件。日後可以開啟「設定」，在「資料」上方按「更改元件」。取消選取會保留登入、設定和聊天室。新對話、工作區、排程與搜尋都會保留。

DeepSeek Harness、Gemini 語音秘書和 API 諮詢模型都會使用你的 API 帳戶，按用量計費。

想先知道原型有哪些功能、公開版附了什麼、語音秘書怎麼設定，可在工作台開啟「設定 → 功能清單與設定條件」。GitHub 上也能閱讀同一份[原型與公開版功能對照表](docs/features.md)。

| 想做的事 | 需要準備 |
| --- | --- |
| 開始聊天 | 選一個核心，安裝對應的官方程式並以自己的帳號登入。使用 DeepSeek Harness 需設定自己的 DeepSeek API 金鑰，費用由該帳戶支付。 |
| 讓 AI 操作網頁 | 設定 K 專用的 Chrome 與瀏覽器助手。無痕操作另需在 Chrome 擴充功能頁允許。 |
| 讓 AI 操作桌面 | 在此電腦安裝並設定 Windows 桌面控制工具。啟用後，操作會使用你的前景視窗、鍵盤和滑鼠。 |
| 與 GPT 秘書通話 | 勾選「GPT 秘書」會一併選取 Codex。用自己的 ChatGPT 訂閱登入 Codex，允許麥克風。用量與可用性依帳號及核心版本。 |
| 與 Gemini 秘書（艾瑪）通話 | 選取「語音秘書艾瑪」，在「API 連線」設定自己的 Gemini Live 金鑰並允許麥克風。依 API 用量計費。預設關閉 Google 搜尋與額外資料夾，詳見[設定說明](docs/windows-install.md#如何核對這台電腦)。 |
| 連結 Muse 等外接助理 | 勾選「外接助理」後，在電腦完成[本機配對](docs/external-assistants.md)。配對預設唯讀，可讀取聊天室與已登記工作區的文字檔。 |
| 使用 Android 手機 K | 同一個 App 可切換工作位置。手機模式需另備 Termux 與所選核心，電腦模式需自己的遠端連線及登入。見[手機 K](#手機-k)。 |
| 用電腦聽寫中文 | 勾選「聽寫」，依[本機聽寫](#本機聽寫)選 Windows、Qwen3-ASR 臺灣版或 Whisper。使用 [GPT 辨識](#gpt-聽寫)可略過本機模型設定。 |
| 使用本機模型或 Colab | 設定自己的推論環境、模型與位置。使用 Colab 時請確認所選帳號及運算費用。 |

## 手機 K

在 Android 10 以上安裝一個 K，就能從「工作位置」切換兩種模式。

- **手機**透過 Termux 執行 GPT 或 Gemini 核心。電腦可以關機，對話仍會透過網路傳給所選供應商。你只需在手機安裝並登入要用的核心。手機專案、對話和草稿與電腦端分開保存。
- **電腦**連回自己的 Windows K，須先設定遠端 HTTPS 連線並登入。按「回手機」可切回手機模式。

允許 Android 通知並連上電腦 K 後，切回手機模式仍會收到電腦端的工作通知。點「K 已連線」回到電腦模式，點工作通知回到原聊天室。滑掉連線通知後，K 會補回。要暫停通知，請按通知上的「結束」，下次開啟 K 時恢復。手機本機工作的進度顯示在手機頁。

### 建置與安裝

在 Windows 原始碼目錄安裝相依套件，準備 JDK 17、Android SDK Platform 36 和 Build Tools 36.0.0，以及 PowerShell 7。建置需要自己的 Tailscale HTTPS 根網址。要連回電腦，請依[手機遠端連線](docs/windows-install.md#手機遠端連線)設定入口。執行下方指令前，請把範例網址換成自己的網址。

**建置 1.0.15 或更新版本時，請先[下載三個離線辨識檔案](docs/phone-asr.md)**，依表格改名並放進主工作樹的 `.local/phone-asr/`。建置程式會核對內容，再將模型與引擎打包進 App。只使用 Windows 工作台可略過這一步。

```powershell
npm ci
pwsh -NoProfile -File android\build.ps1 -ServerOrigin 'https://your-host.tailnet-name.ts.net'
```

建置會先重新產生手機頁，再建立 `android/build/K-<版本>.apk`。第一次簽章會在本儲存庫主工作樹的 `.local/android-keystore` 建立金鑰。請妥善保存整個簽章資料夾，之後的更新必須使用同一金鑰。將 APK 傳到自己的手機，在 Android 系統確認安裝。

透過 Windows K 提供後續更新時，先提高 `android/version.txt` 的版號，再用相同網址與簽章執行上述建置指令，並加上 `-Publish`。如果 Windows K 使用自訂的私有狀態目錄，請一併用 `-StateRoot` 指定該目錄。同版號的檔案不能換成不同內容。App 開啟時會檢查更新，也可以在電腦模式按「App 更新」。下載後會核對檔案，若手機端仍有工作執行中或等候結果，會暫停安裝。

### 手機本機核心設定

以下以 ARM64 手機為例。這是使用 Termux 的相容做法，核心版本與裝置都可能影響結果。公開版已做模擬器測試，尚未用真機登入供應商驗證完整對話。

1. 從 [Termux 官方來源](https://github.com/termux/termux-app) 安裝 Termux。在手機的 Termux 執行下列指令。

   ```sh
   pkg update
   pkg install nodejs-lts proot openssl ca-certificates nano
   mkdir -p ~/.termux
   nano ~/.termux/termux.properties
   ```

   在檔案中設定 `allow-external-apps = true`，存檔後執行 `termux-reload-settings`。接著在 Android 的 K App 資訊頁，手動允許「在 Termux 環境中執行指令」。這個 Termux 設定搭配 Android 權限，會讓你授權的 App 能在 Termux 執行指令，請只授權你信任的 App。[Termux 權限說明](https://github.com/termux/termux-app/wiki/RUN_COMMAND-Intent)

2. 使用 Gemini 時，可參考 [Antigravity 官方安裝說明](https://antigravity.google/docs/getting-started/?tab=cli)在 Termux 嘗試安裝 CLI。K 使用 `~/.local/bin/agy`。安裝後先以 `~/.local/bin/agy --version` 和 `~/.local/bin/agy --help` 確認程式及選項，再執行 `~/.local/bin/agy`，由你完成官方設定與 Google 登入。K 會在每次呼叫前檢查 CLI 是否提供本次對話專用的 `--settings`，不相容就顯示失敗。[官方疑難排解](https://antigravity.google/docs/cli/troubleshooting/)

3. 使用 GPT 時，在 Termux 安裝官方 ARM64 Linux 套件並以裝置碼登入。以下範例指定 Codex 0.174.0。帳號是否支援裝置碼登入由 OpenAI 決定。

   ```sh
   npm install -g --force --ignore-scripts @openai/codex-linux-arm64@0.174.0
   export PROOT_NO_SECCOMP=1
   export SSL_CERT_FILE="$PREFIX/etc/tls/cert.pem"
   export SSL_CERT_DIR="$PREFIX/etc/tls/certs"
   proot -b "$PREFIX/etc/resolv.conf:/etc/resolv.conf" "$PREFIX/lib/node_modules/@openai/codex-linux-arm64/vendor/aarch64-unknown-linux-musl/bin/codex" -c 'model_provider="openai"' -c 'forced_login_method="chatgpt"' login --device-auth
   ```

   依官方畫面自行完成登入。K 使用相同的 Termux 私有登入，不會把電腦登入資料複製到手機。`--force` 是因 npm 在 Android 上安裝 Linux ARM64 套件，`--ignore-scripts` 不執行套件安裝腳本。PRoot 的選項只用於這些程序。

4. 開啟 K 的手機模式，建立專案及 GPT 或 Gemini 對話，讀取該核心實際提供的模型並選擇，再送一則測試訊息。模型、登入、網路或 Termux 權限不可用時，依畫面提示處理。結果未確認時先查看原對話，K 不會自動重送。

### 手機聽寫與工具權限

從 1.0.15 起，**手機模式的聽寫錄音留在這支手機上**。按輸入框旁的「＋」可選擇兩種離線方式。從 1.0.14 升級後會先使用 X-ASR，之後會記住你的選擇。K 不會在失敗時自行切換引擎。手機模式已移除 GPT 訂閱聽寫，連回電腦時仍可用電腦端的聽寫設定。

- **X-ASR 離線聽寫**是預設選項。模型隨 App 安裝，可辨識中文、英文和標點，中文再轉成臺灣繁體。不必先登入 GPT 或另裝語音包。
- **Android 離線聽寫**使用手機系統的語音引擎，需要 Android 13 以上、相容的裝置及已下載的臺灣華語離線語音包。

按麥克風開始。想先核對人名、數字或指令，請按停止查看草稿。按送出箭頭則會在辨識完成後送出文字。聊天仍需網路，送出的文字會交給所選的 AI。

X-ASR 會依停頓分段，連續說話較久也會切段。若其中一段有聲音卻辨識不出文字，可能會看到「明天〔未辨識〕開會」。前後文會留下，必須先補上或刪除所有「〔未辨識〕」才能送出。完全沒有辨識出文字時，可用原引擎重試或捨棄錄音。切換聊天室不會把這段話送到新房間。首次辨識完成前離開 App 會取消這次聽寫，請等草稿出現再切換 App。

一般訊息預設只聊天。按「＋」可為**下一則訊息**選擇下列工具。選項會在送出或切換聊天室後清除。請先移開敏感資料，工具讀到的文字、圖片或指令輸出可能交給所選模型。

- **專案文字檔**可讀取及新建目前手機專案內的單層文字檔，不覆寫同名檔案。
- **手機畫面**需另在 Android 開啟 K 無障礙服務，可讀取及操作一般 App、開啟快捷設定。關閉服務可撤銷畫面存取。銀行、登入和身分驗證請自行操作。
- **單一 App 截圖**另行勾選，需先開啟本次畫面工具，並使用 Android 14 以上。只允許擷取支援的單一視窗。
- **手機指令**開啟後，可直接執行少數固定診斷。其他指令要在 K 前景逐次核准，可能使用 Termux 權限讀寫或刪除檔案、連上網路。看不懂的指令請拒絕。

拍照、麥克風、安裝更新及電池最佳化等系統權限各自依 Android 提示由你選擇。背景執行可能受手機系統限制。

## 秘書室

「艾瑪」（Emma）是我給 Gemini 語音秘書取的名字。**你可以在自己的版本裡，替兩位秘書取任何喜歡的名字。** 改名不會改變通話使用的服務或計費方式。

| 秘書 | 通話用哪個帳號？ |
| --- | --- |
| GPT 秘書 | 透過 Codex 使用自己的 ChatGPT 訂閱，額度與可用性依訂閱方案。 |
| Gemini 秘書（艾瑪） | 使用自己的 Gemini Live API 金鑰，依 API 用量計費。只登入 Gemini 聊天核心還不能撥打這類通話。 |

只選一位秘書時，首次通話就用這位。兩位都選時，先到「秘書室 → 語音設定」指定下一通要用誰。通話中可以靜音、調音量。更改聲音、說話偏好或供應商從下一通生效。聽寫和秘書通話各自選擇，連線失敗不會自動改用另一家。

兩位秘書共用這台電腦上的通話紀錄和筆記，都能查房、讀已登記工作區的文字檔、轉達及開房。公開版會要求秘書在轉達和開房前覆誦，等你當下口頭確認。語音模型有可能聽錯，送出後請到目標房核對。

轉達後可以問「剛才那件事進度如何？」秘書會按這次轉達的短碼核對原對話，分清楚排隊、處理中、已有回覆和無法確認。查進度不需要開啟語音控制。

**語音更正與喊停預設關閉。** 先選至少一位語音秘書，再到「設定 → 更改元件」勾選「語音更正與喊停」。通話時說出房名、正在做的事和要怎麼改，聽完秘書複述再口頭確認。K 會核對當次工作。工作已換就不執行，無法即時更正也不會改排下一輪。Grok 可要求停止，不能用語音插話。停止無法撤回已經執行的動作。這項功能不會開放給外接助理。

### 替秘書取名

目前要在原始碼裡改名。要改艾瑪的中文名和英文名，先改[秘書名稱檔](shared/voice-secretary-name.mjs)的 `SECRETARY_NAME` 和 `SECRETARY_NAME_EN`。要改 GPT 秘書的名字，或讓畫面和自我介紹都使用新名字，可以把下面這段交給自己的 AI。

> 請把我的 Gemini 秘書取名為「小禾」，GPT 秘書取名為「阿澄」。核對[元件選單](frontend/component-picker.jsx)、[秘書室](frontend/secretary-page.jsx)、[語音設定](frontend/voice-settings.jsx)、[通話畫面](frontend/voice-call.jsx)和[自我介紹](src/voice-secretary.mjs)，找出其他仍顯示舊名字的地方。保留服務名稱、計費說明、內部識別碼和設定檔路徑。

## 圖片標示

打開聊天室的圖片，用「圈選」、「箭頭」或「文字」標出位置，再按「加入標示副本」。副本會加入這個聊天室的草稿，原圖保留。請先核對畫面，按送出才會交給模型。若要請 AI 在圖上解說，可把圖片交給支援看圖的核心並請它標出位置。AI 的標示可能有偏差，仍要核對原圖。

## GPT 錄音附件

想請 GPT 聽原音，可在 Codex 聊天室附上 WAV、MP3 或 M4A。送出前先看附件卡片。模型目錄列出聲音輸入時，送出或插話會把原始錄音傳給 OpenAI。其他 GPT 模型只會收到附件路徑，不能據此認定模型聽過內容。遇到錄音過長的提示，可試著分成每段約 10 分鐘，逐段傳送。

經你授權後，使用 K 派工工具的主代理可把同一聊天室、目前工作區上傳的錄音交給支援聲音輸入的 GPT。派工工具須提供 `audioFiles` 欄位，單在任務文字寫路徑不會直接附上聲音。錄音附件不需要開啟麥克風或聽寫。

## 聽寫與語言

我平常用臺灣華語工作，希望說完就能得到繁體中文草稿，所以 K 的聽寫範例、提示詞和文字整理都以臺灣用語為主。**這是這一版的設計選擇。** 你可以依自己的語言、電腦效能和隱私需求，選擇其他開源語音辨識模型，或請自己的 AI 協助修改。

| 你的需求 | 做法 |
| --- | --- |
| 用電腦離線聽寫臺灣華語 | 選 [Qwen3-ASR 臺灣版](#qwen3-asr-臺灣版)。只有主動要求才會下載約 2.19 GB 的模型。安裝程式會核對指定版本，不能直接換成其他 GGUF 檔。 |
| 自己挑選本機模型 | 自行下載授權合適、相容於 faster-whisper 且支援中文的多語模型，用 [Whisper 設定](#windows-語音辨識和-whisper)指定完整資料夾。CPU 就能用，速度和辨識效果請用自己的錄音比較。 |
| 不想裝 Python | 可用已安裝的 Windows 臺灣華語辨識引擎，或選 [GPT 聽寫](#gpt-聽寫)。選 GPT 時錄音會傳到 OpenAI。 |
| 不開電腦，直接在 Android 聽寫 | 在[手機模式](#手機聽寫與工具權限)使用內建的 X-ASR，或改選 Android 離線辨識。電腦上的模型不會複製到手機。 |

**想用英文或其他語言聽寫？** 目前沒有切換語言的選單。電腦版的 [本機辨識程式](scripts/local-dictation.py) 指定中文（`language="zh"`），還會套用中文提示詞、詞彙和繁體字處理。換模型前要先確認格式與語言支援，並一併調整這些設定。換用不同引擎還要修改[安裝檢查](scripts/dictation-settings.mjs)和[本機連接程式](src/local-dictation.mjs)。手機版可參考[調整語言與模型](docs/phone-asr.md#調整語言與模型)。

例如，你可以這樣請自己的 AI 幫忙。

> 請在我的分支把電腦版 Whisper 聽寫改成英文。先看我的電腦能跑哪些相容的開源模型，列出授權、下載大小和硬體需求，等我選好再下載。調整辨識語言、提示詞和文字整理，保留原本的中文用法。用一句含人名和數字的英文試錄，確認停止後文字留在原聊天室的草稿，沒有自動送出。

## GPT 聽寫

選取「Codex」與「聽寫」元件，以自己的 ChatGPT 訂閱完成 Codex 官方登入，再到「設定 → 聽寫」選「GPT 辨識」。預設仍為本機辨識，選擇會保存在這次安裝，下次錄音生效。

GPT 辨識把錄音送到 OpenAI，不需要 Python、Whisper、本機模型、NVIDIA 顯示卡或原型作者的私人詞庫。文字在瀏覽器內簡轉繁，不另做私人詞彙替換。使用 Codex 原生即時語音介面，可用性與用量依你的帳號及核心版本；需要支援 WebRTC v3 的 Codex。若帳號或版本不支援，K 會顯示失敗，不會改用 API 金鑰或另一種辨識方式。

說一句話後按「停止」，文字會留在來源聊天室草稿；按箭頭才會在辨識後送出。若辨識失敗，這段錄音暫留在頁面記憶體，按「重新辨識」才重試原來的辨識方式；取消、重新錄音或關閉頁面會放棄該段錄音。聽寫只擷取使用者原話，不執行口述指令。[功能條件與驗證範圍](docs/gpt-dictation-20261207.md)

## 本機聽寫

選取「聽寫」後，Windows 桌面版和手機連線介面會顯示麥克風圖示；尚未設定時，點選即顯示說明。選擇本機辨識時，一般瀏覽器直接開啟網頁會使用瀏覽器提供的語音服務，啟用前會詢問同意；選 GPT 辨識則使用上述訂閱路徑。Windows 桌面版與手機連線可選 Windows 語音辨識、Qwen3-ASR 臺灣版或 Whisper。後兩者都能用 CPU，也可選配 NVIDIA 加速。

在手機連回電腦用本機辨識，若轉錄等了 30 秒仍沒結束，可繼續等或按「停止等待並保留錄音」。後者會取消原本的自動送出，錄音只暫留在目前頁面。回到來源房間按「重新辨識」，成功後文字只進草稿。重新載入或關閉頁面前請先處理這段錄音。畫面顯示電腦已收到時，代表電腦已核對錄音，轉錄還沒完成。

### Qwen3-ASR 臺灣版

想用自己的電腦聽寫中文，可以選這一項。K 會在本機分段辨識、整理繁體字，遇到疑似重複抄寫提示詞時會拿掉提示再聽。模型回報截斷時會嘗試分段重聽，仍不完整就顯示失敗，保留原草稿。從手機連線使用時，錄音由執行 K 的電腦處理。

這是選用功能。一般安裝和更新不會下載模型或改變原有聽寫方式。以下使用 Windows x64 和 Python 3.11。先完全離開 K，在儲存庫資料夾開啟 PowerShell。若你先前已安裝公開版，請確認這個資料夾的 `Setup-K.ps1` 已有 `-DownloadQwen` 選項。使用官方公開版 `main` 且沒有自行修改時，可先執行 `git pull --ff-only` 更新原始碼。

下面前兩行建立獨立環境並安裝套件，最後一行會下載約 2.19 GB 的 [Maxkuo 臺灣版 Q8_0 模型](https://huggingface.co/Maxkuo/Qwen3-ASR-1.7B-zh-TW-GGUF)，並建置所選版本的 K。

```powershell
py -3.11 -m venv .local\asr
.\.local\asr\Scripts\python.exe -m pip install transcribe-cpp==0.6.0 faster-whisper==1.2.1 numpy==2.2.1 opencc-python-reimplemented==0.1.7
.\Setup-K.ps1 -DictationProvider qwen -DictationPython .\.local\asr\Scripts\python.exe -DownloadQwen
```

已有相同模型時，將最後一行的 `-DownloadQwen` 換成 `-DictationModel "模型的完整檔案路徑"`。安裝程式會核對檔案大小與 SHA-256，已有的檔案不會被覆寫。模型和 Python 套件各自依來源授權使用。K 透過 [transcribe.cpp](https://pypi.org/project/transcribe-cpp/0.6.0/) 辨識，使用 faster-whisper 內附的語音分段功能，無須另備 Whisper 模型。

開啟 K，在「設定 → 更改元件」勾選「聽寫」，到「設定 → 聽寫」選「本機辨識」。按麥克風說一句話再按停止，核對文字有沒有進入草稿。需要顯卡加速或自訂詞彙時，請看[進階設定](docs/windows-install.md#本機聽寫進階設定)。

### Windows 語音辨識和 Whisper

設定 Windows 辨識時，安裝參數是 `-DictationProvider windows`。請先安裝 Windows 繁體中文（臺灣）的語音辨識引擎。選擇 Whisper 時，使用 `-DictationProvider whisper`、`-DictationPython` 與 `-DictationModel` 指定自己的 Python 和本機模型資料夾。Python 環境需可載入 faster-whisper、NumPy 與 OpenCC；目前已驗證 faster-whisper 1.2.1，舊環境須先核對語音分段介面相容性，詳見[核心與聽寫相容性](docs/windows-install.md#核心相容性與更新)。

想先試較小的開源模型，可參考 [Systran 的多語版 faster-whisper-small](https://huggingface.co/Systran/faster-whisper-small)。從[模型檔案頁](https://huggingface.co/Systran/faster-whisper-small/tree/main)下載 `config.json`、`model.bin`、`tokenizer.json` 和 `vocabulary.txt`，合計約 486 MB，放在同一個資料夾。下例沿用上方前兩行建立的 Python 環境，請把路徑改成自己的模型資料夾。選 Whisper 就不用執行下載 Qwen 的那一行。這個範例沿用中文辨識，改聽其他語言請看[聽寫與語言](#聽寫與語言)。

```powershell
.\Setup-K.ps1 -DictationProvider whisper -DictationPython .\.local\asr\Scripts\python.exe -DictationModel "C:\Models\my-whisper-model"
```

若要用顯卡加速，請在同一個標準 Windows Python venv 裡準備與模型執行套件相容的 NVIDIA cuBLAS、cuDNN 及 CUDA 執行程式庫。K 會檢查顯卡的使用率及可用記憶體。低於 2,500 MiB、三次取樣中至少兩次使用率達 70%，或無法載入 GPU 時，會改用 CPU。4,500 MiB 以上可選用 float16。重新開啟 K 後，先說一句話，停止並查看草稿，即可檢查辨識是否正常。

## 請自己的 AI 協助

把下面這句交給能讀取本機專案的 AI 即可。

> 請讀 K 的 README，核對我這台電腦已設定哪些核心和功能，分別告訴我哪些已經實測、哪些只看到設定、哪些還缺東西。先解釋需要的硬體、權限與費用，再幫我設定我選的功能。

每個人使用自己的帳號和金鑰。使用雲端核心時，你送出的內容會交由所選供應商處理；通話時，語音、秘書室共用筆記、近期紀錄、共同偏好、聊天室清單及通話中讀取的內容會送到當通的提供者（GPT 為 OpenAI，艾瑪為 Google）。切換秘書後，先前通話的內容也可能隨共用紀錄送往另一家。分享問題或測試結果前，請先檢查附件中是否含有帳號、金鑰或私人對話。

### 讓 AI 自己查工作台

在已啟用的主聊天室，可以直接問下面這些問題。這些唯讀 MCP 工具沿用核心原有的權限，不必另裝外接助理。

- 「我只選了 Gemini。現在用的是哪個模型？這台電腦的當地時間和 K 版本是什麼？」AI 可查本房狀態、模型目錄、計費方式與系統最近觀察到的登入狀態。目錄列出某個模型，仍要實際使用才能確認能否執行。
- 「先查我勾選的核心還剩多少額度，哪時重設？先不要派工。」查詢可能連到已啟用的供應商。共用額度、個別模型上限和 API 餘額分開列，沒有可靠數字就標示未知。
- 「我剛才改了哪個要求？把這個聊天室裡的原話找出來。」Codex 可查原生紀錄，其他四個核心可查 K 在本房保存的輸入文字。排程、轉達與交接文字也可能出現在紀錄中，不能當成新的授權。
- 「查一下上次交辦的回報，還有我請你留的那則話送出了嗎？」AI 可分頁讀取本房已結案的 K 子代理回報，並查自己送出的留言狀態。留言不會自動喚醒對方。送出、已讀、工作完成是三件事。

查詢結果會提供給目前聊天室的模型，可能包含其他已啟用核心的用量、工作區路徑、附件名稱或本房舊訊息。只想查一家時，請直接指定那一家。工具不會因此替你登入、切換帳號或重送工作。[查詢範圍與驗證紀錄](docs/release-20270101.md)

## Gemini 額度

公開版透過 Antigravity 官方命令 `/usage` 顯示目前登入帳號的模型額度。畫面會列出官方回報的數字與查詢時間。官方未提供的數字顯示為未知。官方回報額度為零且有未來重設時間時，執行中的 Gemini 子代理會顯示額度提醒。K 不會因此重送或切換帳號。私人原型另有查詢方式。[Antigravity 官方命令說明](https://antigravity.google/docs/cli-getting-started)

## 授權

K HARNESS 公開版的原創程式採 GNU Affero General Public License 第 3 版（AGPL-3.0-only）。可以使用、修改、收費或再散布。散布程式時，須依授權條款向收件人提供對應原始碼。修改版透過網路與使用者互動時，應提供免費取得該版本對應原始碼的方式。使用 K 處理的私人文件和對話仍由使用者管理。[完整授權條款](LICENSE)

瀏覽器助手中的 Playwright 上游程式保留原有 Apache-2.0 聲明。各家核心由使用者透過官方管道取得，各自適用供應商提供的授權與服務條款。[瀏覽器助手上游聲明](browser-extension/README.md)

專案側欄使用 DeepSeekHarness 的 MIT 授權程式。[來源與授權全文](docs/third-party-workspace.md)

Google 商家讀取功能需自行設定相容的 Google 商家用戶端及專案綁定。討論中的網頁搜尋選用 Exa 服務，搜尋內容會送往該服務。
