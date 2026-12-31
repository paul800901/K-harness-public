# K HARNESS | An open-source AI workbench for Windows

**Primary authors** GPT, Gemini, Claude

**Concept and development support** [paul800901](https://github.com/paul800901)

[Traditional Chinese](README.md) · **English** · [Quick start](#quick-start) · [Customization](#make-it-your-own) · [Dictation](#dictation-and-language) · [Voice assistants](#voice-assistants) · [Android](#android)

K brings five AI engines into one workspace. Organize a project, keep separate conversations, attach files, schedule tasks and check on background work without switching apps. If you are building your own AI workbench, you can reuse all of that, **replace the K name and icons**, and spend your time on the parts specific to your work.

An *engine* is the provider's program that runs the AI. The *harness* is the software around it that connects your conversations, project folders and tools. Each engine keeps its own sign-in, models, history and permissions.

**Only use Gemini?** Select Gemini on first launch and leave the other four unchecked. You can add another engine later if you want a second opinion. Basic chat runs on integrated graphics. The current interface is in Traditional Chinese. This guide uses English descriptions of the controls.

| AI | Engine | What you need |
| --- | --- | --- |
| GPT | Codex CLI | A ChatGPT account with Codex access |
| Claude | Claude Code | An account with Claude Code access |
| Gemini | Antigravity CLI | A Google account with Antigravity access |
| Grok | Grok Build | A Grok account with access to the tool |
| DeepSeek | DeepSeek Harness | Windows x64, 7-Zip and your own DeepSeek API key. Usage is billed to that account. |

K does not include subscriptions, API credits or model weights. Availability depends on each provider, your plan and the installed engine version.

## Quick start

Install Git for Windows and Node.js 22.19 or later with npm. Open PowerShell in the folder where you want to keep the project. Use Git to clone the repository. The installer needs the Git history, which a ZIP download lacks.

```powershell
git clone https://github.com/paul800901/K-harness-public.git
cd K-harness-public
.\Setup-K.ps1
.\Start-K-Desktop.ps1
```

If Windows blocks scripts, run `powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\Setup-K.ps1` and use the same options with `.\Start-K-Desktop.ps1`. This applies only to that PowerShell process. On managed computers, follow your administrator’s policy.

1. Setup builds and tests the selected Git revision. On first launch, choose the engines and optional features you want. New chats, workspaces, search and scheduling are always available.
2. Open Settings using the gear icon. Under Accounts and engines, use Update on the engine you selected to get its official program. Quit K completely and reopen it.
3. Sign in through the provider's own screen. For DeepSeek, enter your key under API connections. Keep credentials out of the repository and out of chat.
4. Choose a project folder, start a conversation and send a short test message. A reply confirms that this account can use the engine.
5. To change your selection, open Settings and look for Change components above Data. Deselecting a component hides it and preserves your existing settings, sign-in and conversations.

If a feature is visible but unavailable, check its setup message. You can also ask an AI with access to your local checkout to help.

> Read README.en.md and check the components I selected. List what you have tested, what appears configured but is untested, and what is missing. Explain any costs, downloads or permissions before making changes. Leave sign-in and verification to me.

### Updates

Finish active jobs and quit K completely. For an installation that follows this repository's main branch, run `.\Update-K.ps1 -Ref origin/main` from the original folder, then `.\Start-K-Desktop.ps1`. To restore the previous program version, quit K and run `.\Update-K.ps1 -Rollback`. This does not restore conversations. Desktop updates leave your source checkout untouched. If you use the dedicated browser helper, run `.\scripts\Setup-K-Browser.ps1` and reload the extension in K's Chrome profile.

Engine updates are separate. K may withhold a release with known permission issues. Before adopting a new Antigravity release, verify its workspace permissions with [the probe](scripts/antigravity-permission-probe.mjs). The optional `--run` mode uses your official login and subscription quota. Check the executable and the model required by the probe first. If verification cannot run or fails, keep your verified version.

## Make it your own

For example, an interview workbench could use one conversation per interview, audio attachments and project search. You could add your own transcript template and keep the existing scheduler and progress notifications.

You are welcome to give your fork a different name, icon and layout. These are source edits. Keep the license notices, and leave internal IDs and storage paths alone if you only want to change the appearance.

| Surface | Where to edit |
| --- | --- |
| Desktop sidebar, title and icons | [Main view](frontend/main.jsx), [page title](frontend/index.html), [desktop window](src/electron-workbench.mjs), [sidebar image](frontend/assets/k-logo.jpg) and [Windows icon](frontend/assets/k-logo.ico) |
| Installed web app | [Manifest](frontend/public/manifest.webmanifest) and [icons](frontend/public/icons) |
| Android | [Phone view](frontend/phone/main.jsx), [app name](android/res/values/strings.xml) and [launcher artwork](android/res/drawable-nodpi/k_icon.png) |

Commit your changes on your own branch before running `.\Setup-K.ps1 -Ref HEAD`. Setup builds from a Git commit. Build Android separately. See [License](#license) before distributing your version.

## Dictation and language

I designed K for the way I work in Taiwan. I speak Mandarin and want a draft in Traditional Chinese. That choice shows up in the example model, recognition language, vocabulary hints and text cleanup. You can adapt these to your own language and hardware.

| Option | Where speech is processed | What to prepare |
| --- | --- | --- |
| Windows speech recognition | Your PC | The Traditional Chinese (Taiwan) speech engine and `-DictationProvider windows` |
| Qwen3-ASR Taiwan edition | Your PC | The specific Q8_0 model and Python environment below |
| Whisper | Your PC | Your own compatible local faster-whisper model folder and Python environment |
| GPT dictation on Windows or in Computer mode | OpenAI | Codex with a compatible ChatGPT subscription and WebRTC v3 support. No Python or local model required. |
| X-ASR in Phone mode (default) | Your phone | Included in the APK at build time. Recognizes Mandarin and English with punctuation. |
| Android system recognition in Phone mode | Your phone | Android 13 or later, a compatible on-device engine and the Taiwan Mandarin speech pack |

On Windows, enable Dictation in the component picker. In Settings, choose local recognition or GPT for your next recording. GPT sends your audio to OpenAI and converts Simplified Chinese text in the browser. If the selected service fails, K does not silently switch to another provider or API key. In a regular web browser, local mode can use the browser's speech service after asking for consent. Check the service before recording private audio.

Press the microphone, say a sentence, then press Stop to check the draft. The send arrow submits the transcript to the conversation. If recognition fails and a retry is available, the recording is held temporarily in page memory. Closing the page discards it.

### Local setup on Windows

Quit K and open PowerShell at the repository root. For the Taiwan edition on Windows x64, use Python 3.11. The last command explicitly downloads the [Qwen3-ASR Taiwan Q8_0 model](https://huggingface.co/Maxkuo/Qwen3-ASR-1.7B-zh-TW-GGUF), about 2.19 GB. Ordinary setup and updates do not download it.

```powershell
py -3.11 -m venv .local\asr
.\.local\asr\Scripts\python.exe -m pip install transcribe-cpp==0.6.0 faster-whisper==1.2.1 numpy==2.2.1 opencc-python-reimplemented==0.1.7
.\Setup-K.ps1 -DictationProvider qwen -DictationPython .\.local\asr\Scripts\python.exe -DownloadQwen
```

If you already have that exact file, replace `-DownloadQwen` with `-DictationModel "C:\path\to\model.gguf"`. Setup checks the size and SHA-256 digest. A different GGUF file will fail that check.

For Whisper, download a multilingual model that supports Chinese and is compatible with faster-whisper. Check its license. One example is [Systran's multilingual faster-whisper-small](https://huggingface.co/Systran/faster-whisper-small). From its [file list](https://huggingface.co/Systran/faster-whisper-small/tree/main), download `config.json`, `model.bin`, `tokenizer.json` and `vocabulary.txt` into one folder (about 486 MB total). Use the same Python environment above or one with faster-whisper, NumPy and OpenCC. Replace the example path below and run this command **instead of** the Qwen setup command.

```powershell
.\Setup-K.ps1 -DictationProvider whisper -DictationPython .\.local\asr\Scripts\python.exe -DictationModel "C:\Models\my-whisper-model"
```

Both engines can run on a CPU. NVIDIA acceleration is optional. Restart K, choose local recognition, then test a short draft with your own microphone.

### Using another language

Downloading a different model is only part of the change. The [local recognizer](scripts/local-dictation.py) explicitly sets `language="zh"`. Review the language setting, Chinese prompt, vocabulary hints and Traditional Chinese conversion together. A different engine may also need changes to [setup validation](scripts/dictation-settings.mjs) and the [local adapter](src/local-dictation.mjs). For Phone mode, see [changing models on Android](docs/phone-asr.md#changing-models).

Here is a request you can give your AI.

> Adapt desktop Whisper dictation in my fork for English. Compare compatible open-source speech models by license, download size and hardware needs. Wait for me to pick one before downloading it. Adjust the language, prompt and cleanup while keeping the Chinese option. Test a sentence with names and numbers. Verify that Stop leaves the text in the original chat's draft without sending it.

## Working with files, tools and other engines

- **Images.** Circle a detail, add an arrow or label, and attach the annotated copy to your draft. The original is preserved. Check the copy before sending it.
- **Recordings.** Attach WAV, MP3 or M4A in a Codex chat. Check the attachment card before sending. A model with audio input can receive the recording through OpenAI. A file path alone does not mean the model heard the audio. For long recordings, try segments of about ten minutes. Attaching a file does not require dictation.
- **Background work.** Follow individual jobs and distinguish requests for approval from periods without new activity. For Gemini, K uses the current account's official Antigravity `/usage` report. An official zero with a future reset can trigger a warning on a running Gemini job. That warning does not imply the job stopped. K does not switch accounts or repeat the task. Missing numbers stay unknown.
- **Browser and desktop.** Browser automation uses K's dedicated Chrome profile and extension. Desktop control requires a compatible Windows-MCP installation and a full-access main conversation. It can operate your foreground window, mouse and keyboard. The navigation tool checks the final item without activating it.
- **External assistants.** Pair a trusted client locally. The default is read-only access to conversations and text files in registered workspaces. Grant message delivery or room creation separately. Those actions can start jobs with the target room's permissions.

### Ask your AI to check the workbench

Try these questions in a main chat. The built-in, read-only MCP tools follow the engine's permissions. You do not need to pair an external assistant.

- “I selected only Gemini. Which model am I using, what time is it on this computer, and which version of K is running?” K can report the current chat, model catalog, billing route and last observed sign-in state. A catalog entry alone cannot confirm that a model will run.
- “Check my enabled engines and tell me when their quotas reset. Don't start any jobs.” K may contact the selected providers. It reports shared limits, model limits and API balances separately. Missing or expired percentages stay unknown.
- “What exactly did I change in my last request?” Codex can read native history. The other four engines can look up input text that K retained for this chat. That text can include schedules, relays and handoffs. Past messages do not grant new permissions.
- “Find the report from the last job and check whether my note went out.” K can page through saved reports from this chat's completed K workers and check notes sent by this chat. Notes do not wake the recipient. A dispatch receipt cannot confirm that the recipient read the note or completed the work.

The model in this chat receives the results. Depending on your question, they can include other enabled engines' usage, the workspace path, attachment names or earlier messages in this chat. Name a single provider to limit a quota check. These tools do not sign you in, switch accounts or repeat a job.

## Voice assistants

I named the Gemini voice assistant Emma. **You can give either assistant any name you like in your own version of K.** Renaming an assistant leaves the service and billing unchanged.

| Assistant | How calls are billed |
| --- | --- |
| GPT assistant | Uses your ChatGPT subscription through Codex. Availability and usage limits depend on your plan. |
| Gemini assistant (Emma) | Uses your own Gemini Live API key and is billed by usage. Signing in to Gemini for chat alone does not enable these calls. |

Enable either assistant or both. If you select both, choose the assistant for your next call in Voice Settings. To relay a message, ask the assistant to read back the destination and message, then confirm verbally. You can ask for the status of that specific message. Voice correction and stopping are separate, off by default and limited to the current job. Stopping cannot undo completed actions.

Voice calls can share notes, recent call history, preferences, the room list and retrieved content with the selected provider. Switching providers can send earlier material to the new provider. Cloud conversations go to the engine you choose. Optional Exa searches send queries to Exa. Review accounts, costs and access before enabling a service. Remove private details from logs and screenshots before sharing them.

### Name your assistants

Changing names currently takes a source edit. For Emma, start with `SECRETARY_NAME` and `SECRETARY_NAME_EN` in the [shared name file](shared/voice-secretary-name.mjs). These set her Chinese and English names. To rename the GPT assistant as well and catch labels that still use the original names, you can give your AI this request.

> Name my Gemini assistant Robin and my GPT assistant Alex. Check the [component picker](frontend/component-picker.jsx), [assistant page](frontend/secretary-page.jsx), [voice settings](frontend/voice-settings.jsx), [call screen](frontend/voice-call.jsx) and [spoken introductions](src/voice-secretary.mjs). Look for other visible uses of the old names. Keep provider names, billing details, internal IDs and settings paths intact.

## Android

The optional Android app supports Android 10 and later. Choose **Phone** to run GPT or Gemini through Termux with your PC off. The chosen provider still needs a network connection. Choose **Computer** to connect to your Windows workbench. The two modes keep conversations and projects separate.

### Build your own APK

You need a Windows checkout, PowerShell 7, JDK 17, Android SDK Platform 36 and Build Tools 36.0.0. The build requires your own Tailscale HTTPS origin even if you plan to use Phone mode. Change the example hostname below.

**Before building version 1.0.15 or later**, [download the three offline recognition files](docs/phone-asr.md#before-building-the-app) and save them under the listed names in `.local/phone-asr/` in your main checkout. The build verifies each file before bundling the model and runtime. Windows-only users can skip this step.

```powershell
npm ci
pwsh -NoProfile -File android\build.ps1 -ServerOrigin 'https://your-host.tailnet-name.ts.net'
```

Transfer the APK from `android/build` to your phone and confirm installation on the device. Protect the signing key directory at `.local/android-keystore`. In-place updates require the same signing key and a higher version in [android/version.txt](android/version.txt). To offer an update through your own Windows workbench, rebuild with `-Publish` and specify `-StateRoot` if you use a custom state location.

### Phone mode

This ARM64 example depends on your device and CLI versions. The emulator tests use simulated providers. Sign-in and a live conversation still need to be checked on your own phone.

1. Install [Termux](https://github.com/termux/termux-app) and run the following in Termux.

   ```sh
   pkg update
   pkg install nodejs-lts proot openssl ca-certificates nano
   mkdir -p ~/.termux
   nano ~/.termux/termux.properties
   ```

2. Add `allow-external-apps = true`, save and run `termux-reload-settings`. In Android's app permissions for K, allow running commands in Termux. Only give [this permission](https://github.com/termux/termux-app/wiki/RUN_COMMAND-Intent) to apps you trust.
3. For Gemini, follow the [Antigravity CLI setup](https://antigravity.google/docs/getting-started/?tab=cli). Verify `~/.local/bin/agy --version` and `~/.local/bin/agy --help`, then run `~/.local/bin/agy` and sign in. K checks for the per-conversation `--settings` option.
4. For GPT, this example runs the Linux ARM64 Codex package through PRoot. The flags allow installation on Android and skip package installation scripts. Complete the official device sign-in yourself.

   ```sh
   npm install -g --force --ignore-scripts @openai/codex-linux-arm64@0.174.0
   export PROOT_NO_SECCOMP=1
   export SSL_CERT_FILE="$PREFIX/etc/tls/cert.pem"
   export SSL_CERT_DIR="$PREFIX/etc/tls/certs"
   proot -b "$PREFIX/etc/resolv.conf:/etc/resolv.conf" "$PREFIX/lib/node_modules/@openai/codex-linux-arm64/vendor/aarch64-unknown-linux-musl/bin/codex" -c 'model_provider="openai"' -c 'forced_login_method="chatgpt"' login --device-auth
   ```

5. Create a phone project, start a conversation, select an available model and send a short test. You only need to install the engine you plan to use.

**Dictation audio stays on your phone in Phone mode.** Starting in 1.0.15, tap **+** to choose between the built-in X-ASR model and Android's on-device recognizer. K uses OpenCC to convert the Chinese transcript to Traditional Chinese for Taiwan. The Android option requires Android 13 or later and an installed Taiwan Mandarin speech pack. An upgrade from 1.0.14 starts with X-ASR. K remembers your subsequent choice and keeps it if recognition fails. GPT subscription dictation was removed from Phone mode and remains available in Computer mode.

Tap the microphone to start. Tap Stop to review the draft or the send arrow to submit the text when recognition finishes. Sending the message still requires a network connection and shares the text with your chosen AI provider.

X-ASR splits long recordings at pauses or into shorter sections during continuous speech. If it detects sound but gets no words for one section, it can mark a gap and keep the surrounding text. Both automatic and manual sending are blocked until you replace or remove every gap marker. If the entire recording yields no text, you can retry with the same engine or discard it. Switching chats keeps the transcript in the original chat. Leaving the app during the first recognition attempt cancels it and discards the recording. Wait for the draft before switching apps. Check names, numbers and instructions even if no gap is marked.

Phone tools are **off by default for each message**. Use **+** to grant access for the next message. Sending or switching rooms clears the selection. Text, screenshots and command output may reach the selected model.

- Project files allow reading and creating text files directly inside the current project. Existing files are not overwritten.
- Screen access requires the Android accessibility service. It can read and operate supported apps and open quick settings. Turn the service off to revoke access. Handle banking and authentication yourself.
- Screenshots require a separate selection, screen access and Android 14 or later. Capture is limited to a supported app window.
- Phone commands allow a small set of fixed diagnostics. Other commands require individual approval with K in the foreground. They can access the network or change or delete files available to Termux. Reject any command you do not understand.

### Computer mode

Connect both devices to your private Tailscale network. Use Tailscale Serve for HTTPS to `http://127.0.0.1:47832`. Keep Funnel disabled. In the default Windows checkout, replace both examples with your own origin and authorized Tailscale login, then run this once.

```powershell
$state = (Resolve-Path .\.runtime\workbench\vault\private-state).Path
node scripts/configure-remote.mjs --root "$state" --origin "https://your-host.tailnet-name.ts.net" --login "you@example.com"
```

Save the access key securely. K shows it only once. Restart K completely and sign in from the phone. To revoke remote access, run `node scripts/configure-remote.mjs --root "$state" --revoke` from the same PowerShell session. Allowing notifications lets you receive computer job updates while using Phone mode.

## License

K's original public code is licensed under [GNU AGPL version 3 only](LICENSE). You may use, modify, rename, redistribute and charge for your version. Follow the license when distributing it, including the corresponding source requirements. If users interact with your modified version over a network, offer them the corresponding source for that version at no charge. Your private working files and conversations remain yours to manage.

The browser extension retains [Playwright's Apache 2.0 notices](browser-extension/README.md). The workspace sidebar includes [MIT-licensed DeepSeekHarness code](docs/third-party-workspace.md). Provider tools, speech models and dependencies have their own licenses and terms.
