# K HARNESS

K 是 Windows 上的 AI 工作台。你可以在同一個視窗管理專案、聊天室與背景工作。可連接 Codex、Claude Code、Antigravity、Grok 和 DeepSeek Harness。核心由各供應商提供，每個人使用自己的帳號。一般聊天沒有 NVIDIA 顯示卡的需求。

## 第一次使用

第一次開啟 K 時，先選要用的功能。K 只顯示你選的項目，之後可在「設定 → 元件」更改。取消選取會保留登入、設定和聊天室。新對話、工作區、排程與搜尋都會保留。

選好後，依畫面下載核心並登入自己的帳號。選 DeepSeek Harness、艾瑪或 API 諮詢模型時，費用由你的 API 帳戶支付。

想先知道原型有哪些功能、公開版附了什麼、艾瑪怎麼設定，可在工作台開啟「設定 → 功能清單與設定條件」。GitHub 上也能閱讀同一份[原型與公開版功能對照表](docs/features.md)。

第一次安裝可依照[Windows 安裝步驟](docs/windows-install.md)操作。

準備一台 Windows 電腦、Git 和 Node.js 22.19 以上。先用 Git 複製本儲存庫，安裝程式會從你選定的 Git 版本建置桌面程式。工作台可以先開啟，想聊天時再選擇、安裝第一個核心。登入與手機驗證請在供應商的登入畫面自行完成。

| 想做的事 | 需要準備 |
| --- | --- |
| 開始聊天 | 選一個核心，安裝對應的官方程式並以自己的帳號登入。使用 DeepSeek Harness 需設定自己的 DeepSeek API 金鑰，費用由該帳戶支付。 |
| 讓 AI 操作網頁 | 設定 K 專用的 Chrome 與瀏覽器助手。無痕操作另需在 Chrome 擴充功能頁允許。 |
| 讓 AI 操作桌面 | 在此電腦安裝並設定 Windows 桌面控制工具。啟用後，操作會使用你的前景視窗、鍵盤和滑鼠。 |
| 與 GPT 秘書通話 | 勾選「GPT 秘書」會一併選取 Codex。用自己的 ChatGPT 訂閱登入 Codex，允許麥克風。用量與可用性依帳號及核心版本。 |
| 與艾瑪通話 | 選取「語音秘書艾瑪」，在「API 連線」設定自己的 Gemini Live 金鑰並允許麥克風。依 API 用量計費。預設關閉 Google 搜尋與額外資料夾，詳見[設定說明](docs/windows-install.md#如何核對這台電腦)。 |
| 連結 Muse 等外接助理 | 勾選「外接助理」後，在電腦完成[本機配對](docs/external-assistants.md)。配對預設唯讀，可讀取聊天室與已登記工作區的文字檔。 |
| 用手機連回工作台 | 在自己的電腦設定遠端連線、HTTPS 網址與登入。Android 手機端是連回 Windows 工作台的選用配件。 |
| 用電腦聽寫中文 | 勾選「聽寫」，依[本機聽寫](#本機聽寫)選 Windows、Qwen3-ASR 臺灣版或 Whisper。使用 [GPT 辨識](#gpt-聽寫)可略過本機模型設定。 |
| 使用本機模型或 Colab | 設定自己的推論環境、模型與位置。使用 Colab 時請確認所選帳號及運算費用。 |

## 秘書室

只選一位秘書時，首次通話就用這位。兩位都選時，先到「秘書室 → 語音設定」指定下一通要用誰。通話中可以靜音、調音量。更改聲音、說話偏好或供應商從下一通生效。聽寫和秘書通話各自選擇，連線失敗不會自動改用另一家。

兩位秘書共用這台電腦上的通話紀錄和筆記，都能查房、讀已登記工作區的文字檔、轉達及開房。公開版會要求秘書在轉達和開房前覆誦，等你當下口頭確認。語音模型有可能聽錯，送出後請到目標房核對。

## GPT 錄音附件

想請 GPT 聽原音，可在 Codex 聊天室附上 WAV、MP3 或 M4A。送出前先看附件卡片。模型目錄列出聲音輸入時，送出或插話會把原始錄音傳給 OpenAI。其他 GPT 模型只會收到附件路徑，不能據此認定模型聽過內容。遇到錄音過長的提示，可試著分成每段約 10 分鐘，逐段傳送。

經你授權後，使用 K 派工工具的主代理可把同一聊天室、目前工作區上傳的錄音交給支援聲音輸入的 GPT。派工工具須提供 `audioFiles` 欄位，單在任務文字寫路徑不會直接附上聲音。錄音附件不需要開啟麥克風或聽寫。

## GPT 聽寫

選取「Codex」與「聽寫」元件，以自己的 ChatGPT 訂閱完成 Codex 官方登入，再到「設定 → 聽寫」選「GPT 辨識」。預設仍為本機辨識，選擇會保存在這次安裝，下次錄音生效。

GPT 辨識把錄音送到 OpenAI，不需要 Python、Whisper、本機模型、NVIDIA 顯示卡或原型作者的私人詞庫。文字在瀏覽器內簡轉繁，不另做私人詞彙替換。使用 Codex 原生即時語音介面，可用性與用量依你的帳號及核心版本；需要支援 WebRTC v3 的 Codex。若帳號或版本不支援，K 會顯示失敗，不會改用 API 金鑰或另一種辨識方式。

說一句話後按「停止」，文字會留在來源聊天室草稿；按箭頭才會在辨識後送出。若辨識失敗，這段錄音暫留在頁面記憶體，按「重新辨識」才重試原來的辨識方式；取消、重新錄音或關閉頁面會放棄該段錄音。聽寫只擷取使用者原話，不執行口述指令。[功能條件與驗證範圍](docs/gpt-dictation-20261207.md)

## 本機聽寫

選取「聽寫」後，Windows 桌面版和手機連線介面會顯示麥克風圖示；尚未設定時，點選即顯示說明。選擇本機辨識時，一般瀏覽器直接開啟網頁會使用瀏覽器提供的語音服務，啟用前會詢問同意；選 GPT 辨識則使用上述訂閱路徑。Windows 桌面版與手機連線可選 Windows 語音辨識、Qwen3-ASR 臺灣版或 Whisper。後兩者都能用 CPU，也可選配 NVIDIA 加速。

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

開啟 K，在「設定 → 元件」勾選「聽寫」，到「設定 → 聽寫」選「本機辨識」。按麥克風說一句話再按停止，核對文字有沒有進入草稿。需要顯卡加速或自訂詞彙時，請看[進階設定](docs/windows-install.md#本機聽寫進階設定)。

### Windows 語音辨識和 Whisper

設定 Windows 辨識時，安裝參數是 `-DictationProvider windows`。請先安裝 Windows 繁體中文（臺灣）的語音辨識引擎。選擇 Whisper 時，使用 `-DictationProvider whisper`、`-DictationPython` 與 `-DictationModel` 指定自己的 Python 和本機模型資料夾。Python 環境需可載入 faster-whisper、NumPy 與 OpenCC；目前已驗證 faster-whisper 1.2.1，舊環境須先核對語音分段介面相容性，詳見[核心與聽寫相容性](docs/windows-install.md#核心相容性與更新)。若要用顯卡加速，請在同一個標準 Windows Python venv 裡準備與模型執行套件相容的 NVIDIA cuBLAS、cuDNN 及 CUDA 執行程式庫。K 會檢查顯卡的使用率及可用記憶體。低於 2,500 MiB、三次取樣中至少兩次使用率達 70%，或無法載入 GPU 時，會改用 CPU。4,500 MiB 以上可選用 float16。重新開啟 K 後，先說一句話，停止並查看草稿，即可檢查辨識是否正常。

## 請自己的 AI 協助

把下面這句交給能讀取本機專案的 AI 即可。

> 請讀 K 的 README，核對我這台電腦已設定哪些核心和功能，分別告訴我哪些已經實測、哪些只看到設定、哪些還缺東西。先解釋需要的硬體、權限與費用，再幫我設定我選的功能。

每個人使用自己的帳號和金鑰。使用雲端核心時，你送出的內容會交由所選供應商處理；通話時，語音、秘書室共用筆記、近期紀錄、共同偏好、聊天室清單及通話中讀取的內容會送到當通的提供者（GPT 為 OpenAI，艾瑪為 Google）。切換秘書後，先前通話的內容也可能隨共用紀錄送往另一家。分享問題或測試結果前，請先檢查附件中是否含有帳號、金鑰或私人對話。

## Gemini 額度

公開版透過 Antigravity 官方命令 `/usage` 顯示目前登入帳號的模型額度。畫面會列出官方回報的數字與查詢時間。官方未提供的數字顯示為未知。私人原型另有查詢方式。[Antigravity 官方命令說明](https://antigravity.google/docs/cli-getting-started)

## 授權

K HARNESS 公開版的原創程式採 GNU Affero General Public License 第 3 版（AGPL-3.0-only）。可以使用、修改、收費或再散布。散布程式時，須依授權條款向收件人提供對應原始碼。修改版透過網路與使用者互動時，應提供免費取得該版本對應原始碼的方式。使用 K 處理的私人文件和對話仍由使用者管理。[完整授權條款](LICENSE)

瀏覽器助手中的 Playwright 上游程式保留原有 Apache-2.0 聲明。各家核心由使用者透過官方管道取得，各自適用供應商提供的授權與服務條款。[瀏覽器助手上游聲明](browser-extension/README.md)

專案側欄使用 DeepSeekHarness 的 MIT 授權程式。[來源與授權全文](docs/third-party-workspace.md)

Google 商家讀取功能需自行設定相容的 Google 商家用戶端及專案綁定。討論中的網頁搜尋選用 Exa 服務，搜尋內容會送往該服務。選用 Android 手機端時，請在建置時以 `-ServerOrigin` 指定自己的 Tailscale HTTPS 根網址；自訂 Windows 安裝位置時，以 `-StateRoot` 指定該次安裝的狀態目錄。
