# 手機離線聽寫 · Offline dictation for Android

## 建置前先準備

手機 K 1.0.15 起，同一個 APK 內含 X-ASR。即使只打算用電腦模式，建置這個 App 仍需下表三個檔案。只使用 Windows 工作台的人可以略過。這些檔案合計約 180 MB，測試用 APK 約 220 MB。

1. 在 Git 主工作樹根目錄建立 `.local/phone-asr/`。如果你使用多個工作樹，請放在主工作樹。
2. 從表格第一欄逐一下載，照第二欄改名，保留壓縮檔原樣。請確認沒有多一層副檔名。這個資料夾已排除在 Git 之外。
3. 回到[手機 K 建置步驟](../README.md#手機-k)。建置程式會先比對 SHA-256，缺檔或內容不符會停下並指出檔名。請重新核對來源和版本，不要略過檢查。安裝好後，手機聽寫不必再下載 X-ASR。

## Before building the app

Starting with Android app 1.0.15, the same APK includes X-ASR for all users, even if you only use Computer mode. Skip these downloads if you only run the Windows workbench. The three downloads total about 180 MB. The test APK was about 220 MB.

1. Create `.local/phone-asr/` at the root of the main Git checkout. Linked worktrees share this directory.
2. Download each file from the first column and save it under the exact name in the second. Leave the archives intact. Check for duplicate extensions. Git ignores this directory.
3. Follow the [Android build instructions](../README.en.md#android). The build checks every SHA-256 digest first and stops on a missing or mismatched file. Check the release and filename before trying again. The app needs no further X-ASR downloads.

| 下載 · Download | 存成 · Save as | SHA-256 |
| --- | --- | --- |
| [sherpa-onnx 2.0.4 (Android)](https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.4/sherpa-onnx-static-link-onnxruntime-2.0.4.aar) | `engine.aar` | `0a8a733aeec4da28f0a22375606ee1c7d8b9c7125babd707a9a0d4e3a3975087` |
| [Kotlin stdlib 2.2.21](https://repo.maven.apache.org/maven2/org/jetbrains/kotlin/kotlin-stdlib/2.2.21/kotlin-stdlib-2.2.21.jar) | `kotlin.jar` | `6558a3d233da56a20934b32159f9db5f86ed5816ef098f78a2c223dc6abb79dd` |
| [X-ASR INT8 zh-en-punct 2026-06-03](https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-x-asr-zipformer-transducer-zh-en-punct-int8-2026-06-03.tar.bz2) | `x-asr.tar.bz2` | `5d02c36d7b44e886b7c8f0d8e051f8713acab96c264bb6ef9e718be39a6a2224` |

## 調整語言與模型

X-ASR 這一版支援中英文及標點。[辨識程式](../android/src/tw/k/harness/PhoneAsr.java)使用 16 kHz 單聲道語音，[文字整理](../frontend/phone/dictation.mjs)再用 OpenCC 把中文轉為臺灣繁體。快速中英夾雜、同音字、人名或句中漏字仍可能出錯。沒有顯示缺漏標記也請核對重要指令。

若要改用其他開源模型，先確認語言、授權、記憶體需求與 sherpa-onnx 支援的格式。再一起調整[建置程式](../android/build.ps1)的檔案、雜湊、模型設定與文字整理，重新打包及測試。直接替換壓縮檔會被擋下。Android 系統的語音包由[另一條辨識路徑](../android/src/tw/k/harness/PhoneDictation.java)使用。

## Changing models

This X-ASR model recognizes Mandarin and English with punctuation. The [recognizer](../android/src/tw/k/harness/PhoneAsr.java) takes 16 kHz mono audio. [Text cleanup](../frontend/phone/dictation.mjs) uses OpenCC to convert Chinese to Traditional Chinese for Taiwan. Fast language switches, homophones, names and missing words within a phrase can still go unnoticed. Check important instructions even when there is no gap marker.

To adapt another open model, check language coverage, licensing, memory needs and sherpa-onnx compatibility. Update the [build inputs and hashes](../android/build.ps1), model configuration and text cleanup together, then rebuild and test. Replacing just the archive will fail the integrity check. The [Android system recognizer](../android/src/tw/k/harness/PhoneDictation.java) uses its own language pack.

## 第三方來源與授權 · Third-party sources and licenses

本儲存庫提供建置程式與下載連結。若要把建好的 APK 分享給別人，請核對所用版本的授權，隨附所需的授權全文、著作權與第三方聲明，並遵守 [K 的授權](../LICENSE)。

This repository provides build instructions and upstream links. Before sharing a built APK, review the exact versions you include, supply the applicable license texts, copyright and third-party notices, and follow [K's license](../LICENSE).

- [X-ASR](https://github.com/Gilgamesh-J/X-ASR), [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) and [Kotlin](https://github.com/JetBrains/kotlin/tree/v2.2.21/license) use [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0).
- The Android runtime includes [ONNX Runtime](https://github.com/microsoft/onnxruntime/blob/main/LICENSE) under MIT. Review its [third-party notices](https://github.com/microsoft/onnxruntime/blob/main/ThirdPartyNotices.txt).
- [OpenCC-JS](https://github.com/nk2028/opencc-js) uses MIT for code and Apache 2.0 for [dictionary data](https://github.com/nk2028/opencc-js/blob/main/THIRD_PARTY_LICENSES.md). See `LICENSE` and `THIRD_PARTY_LICENSES.md` under `node_modules/opencc-js/`.
