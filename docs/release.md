# Fioly 客户端发版

当前模板仓库直接发行 Fioly。工作流读取根清单的 `version` 作为四个平台的软件版本，协议版本由服务端管理。运行 `node scripts/release/version.mjs` 可查看本次选中的产品、版本、标签、通道和 Android 版本码。[发行工作流](../.github/workflows/release.yml) · [根清单](../package.json) · [产品验收](PRODUCT.md) · [更新边界](ARCHITECHTURE.md#a4-客户端通信)

## 选择构建产品

Fioly 使用小写字标 `fioly` 和默认助手名 `Fio`。兼容原安装的构建标识为 `VALUE_BRAND_PRODUCT=vivian`。桌面安装 ID 为 `com.valuebrand.desktop`，数据目录沿用 `Vivian`，Linux 可执行文件沿用 `vivian`，Android 包名为 `com.valuebrand.app`。旧安装继续使用原仓库、签名、通道和下表中的附件名升级。[Fioly 配置](../products/vivian.json) · [发行源](https://github.com/CaiZongyuan/value-brand/releases)

派生项目编辑空白配置，本地和 Actions 仓库变量都设置 `VALUE_BRAND_PRODUCT=blank`。从 Web 构建到原生打包及汇总，全程使用同一配置。原生打包会核对 Web 构建中的产品和版本，切换配置后先重新构建 Web。[空白配置](../products/blank.json) · [校验逻辑](../products/config.ts)

| 字段 | 配置方法 |
| --- | --- |
| `name`、`assetPrefix` | 应用显示名与发布附件前缀。已发布的附件前缀需保持稳定，以便已安装版本识别更新 |
| `desktopDataName` | 原有桌面数据目录名，省略时使用 `name`。改名前需固定为旧版目录名 |
| `wordmark`、`assistantName` | 可选的登录页和导航字标、默认助手名。用户个人配置和社群模板优先 |
| `desktopId`、`androidId` | 分别填写自有的反向域名标识。Android 的 Kotlin 命名空间可继续用 `com.valuebrand.app` |
| `repository` | 填写派生项目的公开 GitHub `owner/repo`。空值关闭应用内更新，完整发行演练和标签发布都要求填好。标签推送仓库与受信仓库须一致 |
| `defaultServerUrl` | 预设实例的 HTTPS 源，留空时安装版登录页可手填。Web 默认同源，已有 `VITE_SERVER_URL` 构建覆盖和用户保存的地址仍可用 |
| `iconSet` | 可选的多平台图标目录名。参考 [Fioly 图标](../products/fioly)，包含 `web` 日夜图标、`desktop` 平台资源、`android` 启动器资源以及 iOS 深色和着色母版。省略时继续使用单图标配置 |
| `icon`、`webIcon`、`modules` | `icon` 指定 `products/` 内的方形 PNG，留空沿用内置图标。`webIcon` 可提供小尺寸的网页图标，省略时使用 `icon`。模块默认值分别为 `[]` 和 `["community"]`，客户端入口按当前实例实际开放能力显示 |

~~~sh
export VALUE_BRAND_PRODUCT=blank
node scripts/release/version.mjs
pnpm build
~~~

桌面从打包的应用清单读取仓库与前缀，Android 从编译出的 `BuildConfig` 读取。切换实例只改变业务连接。派生项目使用自己的签名凭据和仓库，在验收时核对桌面 `app-update.yml` 的 owner、repo、channel 及 Android 的 `UPDATE_REPOSITORY`、`ASSET_PREFIX`。Fioly 的发行附件沿用 `Vivian` 前缀。

## 选择发布平台

默认构建 `windows,linux,android`。Windows 与 Linux 使用免费的项目更新签名，Android 使用自己的发行证书。一个标签可以只发一个平台，也可以同时发多个平台。用仓库变量 `CLIENT_PLATFORMS` 指定标签发布范围，例如 `android` 或 `windows,linux`。删除变量即可恢复默认。加入 `macos` 会同时构建 Intel 和 Apple Silicon 版本，需要 Apple 签名和公证。选中的目标必须全部通过验证，未选中的目标不参与构建。已公开的版本使用新标签补发。

平台拆分和草稿恢复参考 [T3 Code 的桌面工作流](https://github.com/pingdotgg/t3code/blob/768a92b8e9bf958c8656dda4a86762ffe8e043d2/.github/workflows/release-desktop.yml#L153)与[发布脚本](https://github.com/pingdotgg/t3code/blob/768a92b8e9bf958c8656dda4a86762ffe8e043d2/.github/scripts/publish-release.cjs#L34)。Android 构建与签名参考 [Immich](https://github.com/immich-app/immich/blob/9fb8ce76f51f86d7d84e876dc7628e8fc3f00278/.github/workflows/build-mobile.yml#L137)，跨平台摘要汇总参考 [Zettlr](https://github.com/Zettlr/Zettlr/blob/20f54980b04e61cc6a36571a9615f16d171c697a/.github/workflows/build.yml#L470)。

## 先演练

[首次完整演练](https://github.com/CaiZongyuan/value-brand/actions/runs/52384830837)于 2026-12-29 对 `3b80421` 执行，五个构建目标均通过。[整套测试产物](https://github.com/CaiZongyuan/value-brand/actions/runs/52384830837/artifacts/18087213065)保留至 2027-01-11 21:09 UTC。测试包使用演练身份。macOS 两种架构由 macOS 26 Intel 运行器分别打包，并用 `lipo` 和 `codesign` 检查。实际安装与自动更新仍需使用连续两个受信签名版本验证。

使用 GitHub CLI 可重复演练。运行后把输出中的数字编号填入 `RUN_ID`，在完成后下载。

~~~sh
gh workflow run release.yml --ref main -f platforms=windows,linux,android
gh run view RUN_ID
gh run download RUN_ID --name Vivian-TEST-v0.6.0 --dir deliverables/Vivian-TEST-v0.6.0
~~~

在 GitHub Actions 选择 **Client release → Run workflow**，选待测分支或标签后运行。手动入口只演练。读取 Android 模型草稿附件需要仓库写权限，独立的下载作业只读取指定附件。构建和校验使用只读仓库权限。Windows 使用未签名 NSIS，macOS 使用 ad hoc 签名，Android 使用调试签名。桌面测试版使用独立的 `.test` 安装 ID 与数据目录。测试版关闭应用内更新。请用独立测试环境安装，调试 APK 和正式 APK 具有相同包名，签名不同会导致 Android 拒绝覆盖安装。

选中的目标全部通过后，从本次运行的 Artifacts 下载 `Vivian-TEST-v<版本>`，保留 14 天。测试安装包带 `Vivian-TEST-` 前缀。解压后在目录内执行 `sha256sum --check --strict SHA256SUMS`，macOS 可用 `shasum -a 256 -c SHA256SUMS`。Linux 下载后给 AppImage 添加执行权限。单平台中间产物保留两天，两份 macOS 清单在最终包内合并。

## 准备签名

### Fioly 免费方案

在 Windows 安装 JDK、Node.js 24.18 或更高版本和 GitHub CLI，用仓库管理员账号登录。在仓库根目录用 PowerShell 运行 [setup-signing.ps1](../scripts/release/setup-signing.ps1)。首次运行时在隐藏输入框设置至少 16 位的 Android 密码。脚本在本机创建缺少的签名身份，复用已有文件，并用 `gh secret set --no-store` 预演加密。

~~~powershell
.\scripts\release\setup-signing.ps1
~~~

将 `%USERPROFILE%\.android\vivian-release.p12`、Android 密码和 `%USERPROFILE%\.config\value-brand\CaiZongyuan_value-brand\desktop-update.pem` 安全备份。桌面 PEM 包含私钥。下一步用同一密码将私钥与 Android 凭据写入 GitHub Actions Secrets，将公钥和证书指纹写入 Variables。上传中断后用原文件重试。

~~~powershell
.\scripts\release\setup-signing.ps1 -Upload
~~~

如果只发 Windows 或 Linux，可单独执行 `node scripts/release/desktop-key.mjs --create`，备份后执行 `--preview` 和 `--upload`。两个桌面平台共用同一对 Ed25519 密钥。构建时将公钥 `DESKTOP_UPDATE_PUBLIC_KEY` 写入应用，汇总作业使用 `DESKTOP_UPDATE_PRIVATE_KEY` 签署最终清单。客户端先验证清单原文与同名 `.sig`，再验证安装包的 SHA-512。换密钥会影响已安装客户端的升级。

免费模式下 Windows 可能提示未知发布者。首次安装可用 `gh attestation verify <安装包路径> -R CaiZongyuan/value-brand --signer-workflow CaiZongyuan/value-brand/.github/workflows/release.yml` 验证公开仓库生成的构建来源证明。首次从 Android 调试签名迁移到正式签名时，先备份本机资料，再卸载调试版、安装正式版。此后的更新沿用正式证书。

### 分平台凭据

在 GitHub 仓库 **Settings → Secrets and variables → Actions** 配置下列值。证书和密钥库使用单行 Base64，密码分开填写。私钥及其密码仅放在 Secrets。为 `v*` 标签配置可信维护者的创建权限，保管好原始密钥和恢复副本。

| 平台 | Actions Secrets | 用途 |
| --- | --- | --- |
| Windows、Linux | `DESKTOP_UPDATE_PRIVATE_KEY` | 项目更新私钥，配对公钥填入 Variables 的 `DESKTOP_UPDATE_PUBLIC_KEY` |
| Windows 可选 | `WIN_CSC_LINK`、`WIN_CSC_KEY_PASSWORD` | 额外的代码签名 PFX 及密码。配置后强制校验 Authenticode 和 `app-update.yml` 中的 `publisherName`，后续版本需延续此身份 |
| macOS | `CSC_LINK`、`CSC_KEY_PASSWORD`、`APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID` | Developer ID Application 的 P12 及密码，Apple 账号、应用专用密码与团队 ID。签名后公证并检查装订票据 |
| Android | `ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD` | 发行密钥库、库密码、密钥别名和密钥密码。构建结束后由 `apksigner` 使用临时密钥库签名，结束时清除临时文件 |

在 **Variables** 另设 `ANDROID_CERT_SHA256`。用 `keytool -list -v -keystore <密钥库> -alias <别名>` 查看签名证书的 SHA-256 指纹，允许以冒号分隔。对已有安装使用原证书，首发前核对保管的证书副本。Windows 后续版本沿用受信的发布者身份，macOS 沿用团队和应用 ID。Linux 使用 AppImage 内置块映射和更新清单的 SHA-512。

### 在 Windows 上配置 Android 签名

安装 JDK 和 GitHub CLI，以仓库管理员的账号运行 `gh auth login`。在模板仓库根目录打开 PowerShell。已发行过同包名应用时，使用原签名文件和别名，跳到验证步骤。新建身份只用于首次发行。

1. 首发时运行 `.\scripts\release\android-secrets.ps1 -Create`，在隐藏输入框设置至少 16 位的密码。默认生成 `%USERPROFILE%\.android\vivian-release.p12`，别名为 `vivian`。将密钥库和密码分别备份到安全位置。以后每次发布沿用同一身份。
2. 运行 `.\scripts\release\android-secrets.ps1 -Preview`。脚本验证私钥和证书，显示 SHA-256，并用 `gh secret set --no-store` 在本机检查四个值能否加密。核对指纹和备份。
3. 运行 `.\scripts\release\android-secrets.ps1 -Upload`，写入四项 Android Actions Secrets 和一项指纹变量。已有签名文件时为验证和上传命令添加 `-Keystore 'D:\private\release.jks' -Alias 发布别名`。密钥密码与库密码不同时再传 `-KeyPassword (Read-Host -AsSecureString)`。

在 [Actions Secrets](https://github.com/CaiZongyuan/value-brand/settings/secrets/actions) 与 [Actions Variables](https://github.com/CaiZongyuan/value-brand/settings/variables/actions) 核对名称。[Android 配置脚本](../scripts/release/android-secrets.ps1)

## 推出版本

根清单只接受 `X.Y.Z`。功能更新递增次版本并把补丁号归零，例如 `0.5.0 → 0.6.0`。兼容性修复递增补丁号，例如 `0.6.0 → 0.6.1`。旧版 beta 客户端可直接升级到同一组数字的正式版。

Fioly 的发布和演练工作流从固定提交构建 Speech Runtime 的 WASM，核对 TinyASR 中英文模型、识别 Worker 与 VAD 资源摘要，并携带对应许可证及 TinyASR 源码。[Speech Runtime](https://github.com/CaiZongyuan/speech-runtime/tree/7e5a5a0a9c91573349088c24c956029508fe37d6) · [TinyASR](https://github.com/dkaraush/tinyasr/tree/8bdecc4d2bdd3eb53f3c7961372f8b102ea86dd0)

从 v0.5.0-beta.1 起，Fioly Android ARM64 使用 NDK 28.2.13676358 编译固定版本的原生引擎。构建从仓库草稿 `android-speech-models-1` 读取 `mini1.zip`，按 SHA-256 核对包含 Q8 主干、解码器、音色编码器、Katy 和 Rick 编码音色、原文及许可证的归档。保留该草稿以便重建。更换资源时同步更新工作流中的附件 ID、构建脚本摘要和 SpeechEngine 的资源目录版本。模型适用 NeuTTS Open License v1.1。自建音色保存在手机私有目录。[NeuTTS 引擎](https://github.com/neuphonic/neutts/tree/508ae30ef672c0c523365d1671fbbd29851ada4d/runtime) · [资源装配](../apps/mobile/android-speech.mjs)

本地打包时将工作流的 `android-neutts` 产物解到 `engine` 子目录，旁边放 `mini1.zip`。让 `VALUE_BRAND_ANDROID_SPEECH` 指向两者的父目录，`ANDROID_NDK` 指向 NDK，按常规执行 `pnpm build` 和 `pnpm android`。

从 0.6.2 起，Android 构建和本地语音服务使用普通话与英语混读模型 plain750。构建脚本通过 curl 从固定的 Hugging Face 修订下载主干、模型清单和修改声明，核对 SHA-256 后复用。离线打包可提前将这三个文件放到 `VALUE_BRAND_ANDROID_SPEECH` 下的 `plain750` 目录。Android 首次使用时自动切换模型缓存。本地语音服务通过 Node.js 在数据目录准备独立的模型副本。[模型发布说明](https://huggingface.co/RickC1999/neutts-zh-experiments/tree/1f3927f14d5dae9616fdb732064d8d97e003c121) · [校验及缓存](../scripts/neutts-model.mjs)

1. 更新根版本，运行 `node scripts/release/version.mjs` 查看对应标签、通道和 Android 版本码。提交后演练该提交。确认发布仓库允许工作流写入 Releases，客户端可匿名读取发行源。
2. 在该提交上创建并推送同名版本标签。例如 `0.6.0` 对应 `v0.6.0`，公开为 GitHub 最新正式版，生成 `latest` 更新清单。手动触发工作流用于演练。
3. 标签工作流先检查来源与版本，执行发版测试、类型检查、Vitest、Hono 冒烟测试，构建 Web 和 Worker。构建矩阵检查应用包版本、架构、更新器依赖和平台签名，Windows 另从 ASAR 运行 SQLite Worker，Android 执行 JVM 测试。
4. 汇总作业校验所选平台的文件名、大小、SHA-512 和 APK 摘要，签署桌面清单并生成 `SHA256SUMS`。发布作业复验下载的产物，为公开仓库生成 GitHub 构建来源证明，再创建草稿。重跑同一工作流时只补传该运行、该提交的草稿中缺少的文件。逐项对照远端附件摘要并复核标签提交，全部一致后公开。

以下命令以已完成演练并配置签名凭据的候选提交为例。`REVIEWED_SHA` 指向实际通过的提交。推送标签会触发正式发布。

~~~sh
git tag -a v0.6.0 REVIEWED_SHA -m "Vivian 0.6.0"
git push origin refs/tags/v0.6.0
~~~

## 客户端更新行为

桌面和 Android 发行版发现适用的新版本时，登录页和应用内都显示版本提示。「查看更新」打开说明、下载进度和安装操作，关闭后回到原页面。选择「稍后」或查看后，本机记住该版本，可随时从「我的 → 软件更新」继续。发现另一个新版会再次提示。Web 跟随实例部署。

桌面安装版启动约 30 秒后检查，以后每 6 小时检查。Android 发行版启动时对照上次检查时间，成功后间隔 6 小时，失败后间隔 15 分钟。可从「我的 → 软件更新」主动检查。自动下载默认关闭。客户端从受信仓库最近 100 条发布中筛选目标平台与适用通道的最高版本。Windows 使用 NSIS，macOS 使用系统签名和 Squirrel，Linux 使用 AppImage。Android 点「安装更新」后由系统确认。首次授权安装来源时，允许并返回将继续当前安装。若旧安装器仍显示相同版本，从 GitHub Releases 下载新版本的原名 APK 覆盖安装。Android 调试包与未包含更新配置的桌面便携包提供手动安装。更新器只访问固定的项目发行源及 GitHub 授权的资产下载域名。应用服务器地址与更新源分开配置。

| 目标 | 发行附件，以 `<tag>` 表示含 v 前缀的标签 | 更新清单 |
| --- | --- | --- |
| Windows x64 | `Vivian-Windows-x64-<tag>.exe` | `latest.yml` |
| macOS x64、arm64 | `Vivian-macOS-<架构>-<tag>.dmg` 和同名 `.zip` | `latest-mac.yml`，更新器按架构选择 ZIP |
| Linux x64 | `Vivian-Linux-x64-<tag>.AppImage` | `latest-linux.yml` |
| Android | `Vivian-Android-<tag>.apk` 和 `Vivian-Android-<tag>.apk.sha256` | [GitHub Releases API](https://api.github.com/repos/CaiZongyuan/value-brand/releases)，摘要文件首列为 64 位十六进制 SHA-256 |

Windows 和 macOS 还发布同名 `.blockmap`。Android 的 `versionName` 与根版本一致，`versionCode = ((major × 100 + minor) × 100 + patch) × 1000 + 999`。minor 和 patch 取 0 到 99，版本码须在 1 到 2100000000 内。沿用历史版本码映射，`0.6.0-beta → 0.6.0 → 0.6.1` 对应 `600000 → 600999 → 601999`。Android 每次将目标 APK 写入独立系统安装会话，复核实际写入内容的 SHA-256 后直接打开系统确认。

## 验收、暂停与恢复

用上一版正式安装包和上一版 beta 分别在「我的」检查更新。核对旧版 beta 升到正式版，以及正式版升到下一个补丁版本。检查无更新、说明和进度、手动及自动下载、断网后重试、损坏文件拒绝、取消安装后重新检查。确认重启或系统安装完成后，实例、账号、草稿和本机备注可继续使用。

缺少签名配置时按失败步骤列出的名称补齐，再从原标签运行记录重跑。上传中断时优先重跑失败的发布作业，复用已验证的产物和原草稿。若已上传的文件摘要冲突，工作流会停止，核对产物和草稿来源后再处理。保留上一个可用 Release 及附件。已公开版本出现问题时暂停继续发版，撤下问题发布并恢复上一版的 Latest 指向。以可用提交为基础修复，沿用签名并提高版本号，先演练再发布修复版，已升级用户通过正常更新路径安装。

## 本地复验

使用 Node 24.18、根 `packageManager` 指定的 pnpm，Android 另需 `JAVA_HOME` 指向 JDK 21、`ANDROID_HOME` 指向含 `platforms;android-37.0` 和 `build-tools;36.0.0` 的 SDK。在仓库根目录运行以下命令。

~~~sh
pnpm install --frozen-lockfile
node --test scripts/release/*.test.mjs
pnpm exec vitest run packages/updates
pnpm build
node apps/desktop/build-runtime.mjs
node scripts/release/desktop.mjs x64
~~~

macOS 的 Apple Silicon 目标将最后一个参数换成 `arm64`。Windows 打包后可运行 `pnpm exec electron scripts/release/worker-smoke.cjs`。Android 使用 `node apps/mobile/build.mjs debug :app:testDebugUnitTest` 和 `node scripts/release/android.mjs`。本地产物在 `scripts/release/out/parts/client-*`，将 `CLIENT_PLATFORMS` 设为本次实际构建的平台集合后运行 `node scripts/release/artifacts.mjs`，检查 `scripts/release/out/verified/`。每轮汇总使用独立的产物目录，缺失和多余的平台都会导致校验失败。
