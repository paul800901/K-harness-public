# Builds the K phone app (WebView shell + ongoing notification) with the Android SDK tools
# directly, using the user's Android SDK.
#   pwsh -File android\build.ps1 -ServerOrigin https://your-host.ts.net
#   Add -Publish to offer it through the owner's own workbench.
# The signing key lives outside Git in <main checkout>\.local\android-keystore; losing it
# means the app can no longer be updated in place (uninstall + reinstall).
param(
    [Parameter(Mandatory=$true)][Uri]$ServerOrigin,
    [switch]$Publish,
    [string]$StateRoot,
    [string]$OutputDirectory,
    [switch]$Unsigned
)
$ErrorActionPreference = 'Stop'
if ($Publish -and $Unsigned) { throw '未簽章的 APK 不能提供更新。' }
if (-not $ServerOrigin.IsAbsoluteUri -or $ServerOrigin.Scheme -ne 'https' -or
    $ServerOrigin.Host -notmatch '^[A-Za-z0-9.-]+\.ts\.net$' -or $ServerOrigin.UserInfo -or
    $ServerOrigin.AbsolutePath -ne '/' -or $ServerOrigin.Query -or $ServerOrigin.Fragment) {
    throw '請指定你自己的 Tailscale HTTPS 根網址。'
}
$root = $PSScriptRoot
$sdk = if ($env:ANDROID_HOME) { $env:ANDROID_HOME } else { Join-Path $env:LOCALAPPDATA 'Android\Sdk' }
$bt = Join-Path $sdk 'build-tools\36.0.0'
$androidJar = Join-Path $sdk 'platforms\android-36\android.jar'
$jdkBin = Split-Path (Get-Command javac).Source
# The main checkout, also when building from a worktree.
$mainRoot = Split-Path (git -C $root rev-parse --path-format=absolute --git-common-dir)
if (-not $StateRoot) {
    $StateRoot = Join-Path $mainRoot '.runtime\workbench\vault\private-state'
}

$version = (Get-Content (Join-Path $root 'version.txt') -Raw).Trim()   # e.g. 1.0.0
$parts = $version.Split('.')
$versionCode = [int]$parts[0] * 10000 + [int]$parts[1] * 100 + [int]$parts[2]

$out = if ($OutputDirectory) { $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory) } else { Join-Path $root 'build' }
if ($OutputDirectory -and (Test-Path -LiteralPath $out)) { throw '指定的輸出目錄已存在；請選用新的空位置。' }

function Run($exe, [string[]]$argv) {
    & $exe @argv
    if ($LASTEXITCODE -ne 0) { throw "$exe 失敗（$LASTEXITCODE）" }
}

# Offline build inputs are prepared once on the build machine. Do not fetch code at build/run time.
$asr = Join-Path $mainRoot '.local\phone-asr'
$hashes = @{
    'engine.aar' = '0a8a733aeec4da28f0a22375606ee1c7d8b9c7125babd707a9a0d4e3a3975087'
    'kotlin.jar' = '6558a3d233da56a20934b32159f9db5f86ed5816ef098f78a2c223dc6abb79dd'
    'x-asr.tar.bz2' = '5d02c36d7b44e886b7c8f0d8e051f8713acab96c264bb6ef9e718be39a6a2224'
}
foreach ($name in $hashes.Keys) {
    $inputPath = Join-Path $asr $name
    if (!(Test-Path -LiteralPath $inputPath -PathType Leaf) -or (Get-FileHash -Algorithm SHA256 -LiteralPath $inputPath).Hash -ne $hashes[$name]) {
        throw "手機離線辨識檔案缺少或未通過核對，請查看 docs/phone-asr.md（$name）"
    }
}

$repoRoot = Split-Path $root
$vite = Join-Path $repoRoot 'node_modules\vite\bin\vite.js'
if (-not (Test-Path -LiteralPath $vite -PathType Leaf)) { throw '找不到 Vite；請先依專案安裝相依套件。' }
Push-Location -LiteralPath $repoRoot
try { Run (Get-Command node).Source @($vite, 'build', '--config', (Join-Path $repoRoot 'vite.phone.config.mjs')) }
finally { Pop-Location }
$assetFiles = @('phone/index.html', 'phone/phone.js', 'phone/phone.css',
    'remote/layout.js', 'remote/layout.css', 'termux/phone-core.cjs', 'termux/phone-screen.cjs')
foreach ($asset in $assetFiles) {
    if (-not (Test-Path -LiteralPath (Join-Path $root "assets/$asset") -PathType Leaf)) {
        throw "找不到手機資源 $asset。"
    }
}
if (Test-Path -LiteralPath $out) {
    if ($OutputDirectory) { throw '指定的輸出目錄已存在；請選用新的空位置。' }
    # The previous build output goes to the Recycle Bin (project rule: no permanent deletes).
    Add-Type -AssemblyName Microsoft.VisualBasic
    [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($out, 'OnlyErrorDialogs', 'SendToRecycleBin')
}
New-Item -ItemType Directory -Force "$out\gen", "$out\classes", "$out\dex" | Out-Null

Run "$env:SystemRoot\System32\tar.exe" @('-xf', "$asr\engine.aar", '-C', $out, 'classes.jar', 'jni')
$model = 'sherpa-onnx-x-asr-zipformer-transducer-zh-en-punct-int8-2026-06-03'
$weights = @{
    'encoder.onnx' = 'encoder-epoch-99-avg-1.int8.onnx'
    'decoder.onnx' = 'decoder-epoch-99-avg-1.onnx'
    'joiner.onnx' = 'joiner-epoch-99-avg-1.int8.onnx'
    'tokens.txt' = 'tokens.txt'
}
Run "$env:SystemRoot\System32\tar.exe" (@('-xf', "$asr\x-asr.tar.bz2", '-C', $out) + @($weights.Values | ForEach-Object { "$model/$_" }))

Write-Host '1/6 編譯資源'
Run "$bt\aapt2.exe" @('compile', '--dir', "$root\res", '-o', "$out\res.zip")

Write-Host '2/6 連結資源'
Run "$bt\aapt2.exe" @('link', '-o', "$out\base.apk", '-I', $androidJar,
    '--manifest', "$root\AndroidManifest.xml", '--java', "$out\gen",
    '--min-sdk-version', '29', '--target-sdk-version', '34',
    '--version-code', "$versionCode", '--version-name', $version,
    "$out\res.zip")

Write-Host '3/6 編譯 Java'
$configDir = Join-Path $out 'gen\tw\k\harness'
New-Item -ItemType Directory -Force $configDir | Out-Null
$origin = $ServerOrigin.GetLeftPart([UriPartial]::Authority)
"package tw.k.harness; final class ServerConfig { static final String ORIGIN = `"$origin`"; }" |
    Set-Content -LiteralPath (Join-Path $configDir 'ServerConfig.java') -Encoding ascii
$sources = @(Get-ChildItem "$root\src", "$out\gen" -Recurse -Filter *.java | ForEach-Object FullName)
Run "$jdkBin\javac.exe" (@('-encoding', 'UTF-8', '-source', '17', '-target', '17', '-Xlint:-options',
    '-classpath', "$androidJar;$out\classes.jar;$asr\kotlin.jar", '-d', "$out\classes") + $sources)

Write-Host '4/6 轉成 Android 執行檔'
Push-Location -LiteralPath "$out\classes"
try {
    $classes = @(Get-ChildItem -File -Recurse -Filter *.class -Name)
    Run "$bt\d8.bat" (@('--release', '--min-api', '29', '--lib', $androidJar, '--output', "$out\dex", "$out\classes.jar", "$asr\kotlin.jar") + $classes)
} finally { Pop-Location }

Write-Host '5/6 打包'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::Open("$out\base.apk", 'Update')
try {
    [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, "$out\dex\classes.dex", 'classes.dex') | Out-Null
    foreach ($lib in Get-ChildItem "$out\jni\*\*.so" -File) {
        $entry = 'lib/' + $lib.Directory.Name + '/' + $lib.Name
        [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $lib.FullName, $entry) | Out-Null
    }
    foreach ($name in $weights.Keys) {
        $file = Join-Path "$out\$model" $weights[$name]
        [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $file, "assets/asr/$name",
            [System.IO.Compression.CompressionLevel]::NoCompression) | Out-Null
    }
    foreach ($asset in $assetFiles) {
        [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, (Join-Path $root "assets/$asset"), "assets/$asset") | Out-Null
    }
} finally { $zip.Dispose() }
Run "$bt\zipalign.exe" @('-f', '4', "$out\base.apk", "$out\aligned.apk")

if ($Unsigned) {
    $apk = Join-Path $out "K-$version-unsigned.apk"
    Copy-Item -LiteralPath "$out\aligned.apk" -Destination $apk
    Write-Host "已產生未簽章的測試 APK：$apk"
    return
}

Write-Host '6/6 簽章'
$ksDir = Join-Path $mainRoot '.local\android-keystore'
$ks = Join-Path $ksDir 'release.jks'
$ksProps = Join-Path $ksDir 'keystore.properties'
$hasKeystore = Test-Path -LiteralPath $ks
$hasProperties = Test-Path -LiteralPath $ksProps
if ($hasKeystore -ne $hasProperties) { throw '簽章金鑰與設定檔必須同時存在；請先核對原有檔案。' }
if ($hasKeystore -and (-not (Test-Path -LiteralPath $ks -PathType Leaf) -or -not (Test-Path -LiteralPath $ksProps -PathType Leaf))) {
    throw '簽章金鑰或設定不是檔案，請先核對。'
}
$apk = Join-Path $out "K-$version.apk"
try {
    if (-not $hasKeystore) {
        New-Item -ItemType Directory -Force $ksDir | Out-Null
        $pw = [Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
        $env:K_PUBLIC_ANDROID_SIGNING_PASSWORD = $pw
        Run "$jdkBin\keytool.exe" @('-genkeypair', '-keystore', $ks, '-alias', 'k', '-keyalg', 'RSA',
            '-keysize', '2048', '-validity', '36500', '-storepass:env', 'K_PUBLIC_ANDROID_SIGNING_PASSWORD',
            '-keypass:env', 'K_PUBLIC_ANDROID_SIGNING_PASSWORD', '-dname', 'CN=K')
        "storePassword=$pw" | Set-Content -LiteralPath $ksProps -Encoding ascii
    } else {
        $propsText = Get-Content -LiteralPath $ksProps -Raw
        if ($propsText -notmatch '(?m)^storePassword=(\S+)\s*$') { throw '簽章設定檔格式不符，請先核對。' }
        $pw = $Matches[1]
    }
    $env:K_PUBLIC_ANDROID_SIGNING_PASSWORD = $pw
    Run "$bt\apksigner.bat" @('sign', '--ks', $ks, '--ks-key-alias', 'k', '--ks-pass', 'env:K_PUBLIC_ANDROID_SIGNING_PASSWORD',
        '--key-pass', 'env:K_PUBLIC_ANDROID_SIGNING_PASSWORD', '--out', $apk, "$out\aligned.apk")
} finally {
    Remove-Item -LiteralPath Env:K_PUBLIC_ANDROID_SIGNING_PASSWORD -ErrorAction SilentlyContinue
    $pw = $null
    $propsText = $null
}
Run "$bt\apksigner.bat" @('verify', $apk)
Write-Host "完成：$apk"

if ($Publish) {
    # K offers it to the phone at /api/android/shell. Each version has its own file and the
    # description is switched last, so the phone never sees a version whose file is not there.
    $dir = Join-Path $StateRoot '.local\android-shell'
    New-Item -ItemType Directory -Force $dir | Out-Null
    $target = Join-Path $dir "k-shell-$versionCode.apk"
    $sha256 = (Get-FileHash $apk -Algorithm SHA256).Hash.ToLowerInvariant()
    # A published version never changes: a phone may still hold its description.
    if (Test-Path $target) {
        if ((Get-FileHash $target -Algorithm SHA256).Hash.ToLowerInvariant() -ne $sha256) {
            throw "版本 $version 已發布過且內容不同；請先提高 version.txt 的版本號再發布。"
        }
    } else {
        Copy-Item $apk "$target.tmp" -Force
        Move-Item "$target.tmp" $target
    }
    $info = [ordered]@{
        versionCode = $versionCode
        versionName = $version
        size = (Get-Item $apk).Length
        sha256 = $sha256
    }
    $info | ConvertTo-Json | Set-Content (Join-Path $dir 'k-shell.json.tmp') -Encoding utf8NoBOM
    Move-Item (Join-Path $dir 'k-shell.json.tmp') (Join-Path $dir 'k-shell.json') -Force
    Write-Host "已提供給手機更新：$dir（$version）"
}
