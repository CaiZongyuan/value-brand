# Vivian 客户端发版

当前模板仓库直接发行 Vivian。工作流读取根清单的 `version` 作为四个平台的软件版本，协议版本由服务端管理。运行 `node scripts/release/version.mjs` 可查看本次选中的产品、版本、标签、通道和 Android 版本码。[发行工作流](../.github/workflows/release.yml) · [根清单](../package.json) · [产品验收](PRODUCT.md) · [更新边界](ARCHITECHTURE.md#a4-客户端通信)

## 选择构建产品

默认 `VALUE_BRAND_PRODUCT=vivian`。桌面安装 ID 为 `com.valuebrand.desktop`，数据目录沿用 `Vivian`，Linux 可执行文件沿用 `vivian`，Android 包名为 `com.valuebrand.app`。旧安装继续使用原仓库、签名、通道和下表中的附件名升级。[Vivian 配置](../products/vivian.json) · [发行源](https://github.com/CaiZongyuan/value-brand/releases)

派生项目编辑空白配置，本地和 Actions 仓库变量都设置 `VALUE_BRAND_PRODUCT=blank`。从 Web 构建到原生打包及汇总，全程使用同一配置。原生打包会核对 Web 构建中的产品和版本，切换配置后先重新构建 Web。[空白配置](../products/blank.json) · [校验逻辑](../products/config.ts)

| 字段 | 配置方法 |
| --- | --- |
| `name`、`assetPrefix` | 显示名也用于桌面数据目录。附件前缀用英文字母开头，可含数字和连字符。首次发行后保持两者稳定 |
| `desktopId`、`androidId` | 分别填写自有的反向域名标识。Android 的 Kotlin 命名空间可继续用 `com.valuebrand.app` |
| `repository` | 填写派生项目的公开 GitHub `owner/repo`。空值关闭应用内更新，完整发行演练和标签发布都要求填好。标签推送仓库与受信仓库须一致 |
| `defaultServerUrl` | 预设实例的 HTTPS 源，留空时安装版登录页可手填。Web 默认同源，已有 `VITE_SERVER_URL` 构建覆盖和用户保存的地址仍可用 |
| `icon`、`modules` | 可选 `products/` 内的方形 PNG 文件名，留空沿用各端内置图标。模块默认值分别为 `[]` 和 `["community"]`，客户端入口按当前实例实际开放能力显示 |

~~~sh
export VALUE_BRAND_PRODUCT=blank
node scripts/release/version.mjs
pnpm build
~~~

桌面从打包的应用清单读取仓库与前缀，Android 从编译出的 `BuildConfig` 读取。切换实例只改变业务连接。派生项目使用自己的签名凭据和仓库，在验收时核对桌面 `app-update.yml` 的 owner、repo、channel 及 Android 的 `UPDATE_REPOSITORY`、`ASSET_PREFIX`。以下命令和附件名以 Vivian 为例。

## 先演练

[首次完整演练](https://github.com/CaiZongyuan/value-brand/actions/runs/52384830837)于 2026-12-29 对 `3b80421` 执行，五个构建目标均通过。[整套测试产物](https://github.com/CaiZongyuan/value-brand/actions/runs/52384830837/artifacts/18087213065)保留至 2027-01-11 21:09 UTC。测试包使用演练身份。macOS 两种架构由 macOS 26 Intel 运行器分别打包，并用 `lipo` 和 `codesign` 检查。实际安装与自动更新仍需使用连续两个受信签名版本验证。

使用 GitHub CLI 可重复演练。运行后把输出中的数字编号填入 `RUN_ID`，在完成后下载。

~~~sh
gh workflow run release.yml --ref main
gh run view RUN_ID
gh run download RUN_ID --name Vivian-TEST-v0.3.0-beta.1 --dir deliverables/Vivian-TEST-v0.3.0-beta.1
~~~

在 GitHub Actions 选择 **Client release → Run workflow**，选待测分支或标签后运行。手动入口只演练，所有作业使用只读仓库权限。Windows 使用未签名 NSIS，macOS 使用 ad hoc 签名，Android 使用调试签名。桌面测试版使用独立的 `.test` 安装 ID 与数据目录。测试版关闭应用内更新。请用独立测试环境安装，调试 APK 和正式 APK 具有相同包名，签名不同会导致 Android 拒绝覆盖安装。

五个目标全部通过后，从本次运行的 Artifacts 下载 `Vivian-TEST-v<版本>`，保留 14 天。测试安装包带 `Vivian-TEST-` 前缀。解压后在目录内执行 `sha256sum --check --strict SHA256SUMS`，macOS 可用 `shasum -a 256 -c SHA256SUMS`。Linux 下载后给 AppImage 添加执行权限。单平台中间产物保留两天，两份 macOS 清单在最终包内合并。

## 准备签名

在 GitHub 仓库 **Settings → Secrets and variables → Actions** 配置下列值。证书和密钥库使用单行 Base64，密码分开填写。私钥及其密码仅放在 Secrets。为 `v*` 标签配置可信维护者的创建权限，保管好原始密钥和恢复副本。

| 平台 | Actions Secrets | 用途 |
| --- | --- | --- |
| Windows | `WIN_CSC_LINK`、`WIN_CSC_KEY_PASSWORD` | 代码签名 PFX 及密码。校验安装程序的 Authenticode 签名，应用内 `app-update.yml` 应含证书发布者 `publisherName` |
| macOS | `CSC_LINK`、`CSC_KEY_PASSWORD`、`APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID` | Developer ID Application 的 P12 及密码，Apple 账号、应用专用密码与团队 ID。签名后公证并检查装订票据 |
| Android | `ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD` | 发行密钥库、库密码、密钥别名和密钥密码。构建结束后由 `apksigner` 使用临时密钥库签名，结束时清除临时文件 |

在 **Variables** 另设 `ANDROID_CERT_SHA256`。用 `keytool -list -v -keystore <密钥库> -alias <别名>` 查看签名证书的 SHA-256 指纹，允许以冒号分隔。对已有安装使用原证书，首发前核对保管的证书副本。Windows 后续版本沿用受信的发布者身份，macOS 沿用团队和应用 ID。Linux 使用 AppImage 内置块映射和更新清单的 SHA-512。

### 在 Windows 上配置 Android 签名

安装 JDK 和 GitHub CLI，以仓库管理员的账号运行 `gh auth login`。在 Vivian 仓库根目录打开 PowerShell。已发行过同包名应用时，使用原签名文件和别名，跳到验证步骤。新建身份只用于首次发行。

1. 首发时运行 `.\scripts\release\android-secrets.ps1 -Create`，在隐藏输入框设置至少 16 位的密码。默认生成 `%USERPROFILE%\.android\vivian-release.p12`，别名为 `vivian`。将密钥库和密码分别备份到安全位置。以后每次发布沿用同一身份。
2. 运行 `.\scripts\release\android-secrets.ps1 -Preview`。脚本验证私钥和证书，显示 SHA-256，并用 `gh secret set --no-store` 在本机检查四个值能否加密。核对指纹和备份。
3. 运行 `.\scripts\release\android-secrets.ps1 -Upload`，写入四项 Android Actions Secrets 和一项指纹变量。已有签名文件时为验证和上传命令添加 `-Keystore 'D:\private\release.jks' -Alias 发布别名`。密钥密码与库密码不同时再传 `-KeyPassword (Read-Host -AsSecureString)`。

在 [Actions Secrets](https://github.com/CaiZongyuan/value-brand/settings/secrets/actions) 与 [Actions Variables](https://github.com/CaiZongyuan/value-brand/settings/variables/actions) 核对名称。Android 会校验覆盖安装的签名，调试包和发行包使用不同证书。迁移前先处理设备本地资料。正式标签工作流还需准备上表的 Windows 和 macOS 签名。[Android 配置脚本](../scripts/release/android-secrets.ps1)

## 推出版本

1. 更新根版本，运行 `node scripts/release/version.mjs` 查看对应标签、通道和 Android 版本码。提交后演练该提交。确认发布仓库允许工作流写入 Releases，客户端可匿名读取发行源。
2. 在该提交上创建并推送同名版本标签。`0.3.0-beta.1` 对应 `v0.3.0-beta.1`，生成 GitHub 预发布与 `beta` 清单。`0.3.0` 对应 `v0.3.0`，生成最新正式发布与 `latest` 清单。手动选中标签依然只产出测试包。
3. 标签工作流先检查来源与版本，执行发版测试、类型检查、Vitest、Hono 冒烟测试，构建 Web 和 Worker。构建矩阵检查应用包版本、架构、更新器依赖和平台签名，Windows 另从 ASAR 运行 SQLite Worker，Android 执行 JVM 测试。
4. 汇总作业检查目标齐全、清单内的文件名、大小、SHA-512 和 APK 摘要，为全部附件生成 `SHA256SUMS`。只有发布作业有 `contents: write`，它从验证通过的 Actions artifact 创建草稿，逐项对照 GitHub 附件摘要并复核标签提交，全部一致后公开。

以下命令以已完成演练并配置签名凭据的候选提交为例。`REVIEWED_SHA` 指向实际通过的提交。推送标签会触发公开预发布。

~~~sh
git tag -a v0.3.0-beta.1 REVIEWED_SHA -m "Vivian 0.3.0 beta 1"
git push origin refs/tags/v0.3.0-beta.1
~~~

## 客户端更新行为

桌面和 Android 发行版发现适用的新版本时，登录页和应用内都显示版本提示。「查看更新」打开说明、下载进度和安装操作，关闭后回到原页面。选择「稍后」或查看后，本机记住该版本，可随时从「我的 → 软件更新」继续。发现另一个新版会再次提示。Web 跟随实例部署。

桌面安装版启动约 30 秒后检查，以后每 6 小时检查。Android 发行版启动时对照上次检查时间，成功后间隔 6 小时，失败后间隔 15 分钟。可从「我的 → 软件更新」主动检查。自动下载默认关闭。Windows 通过 NSIS 和 Authenticode 校验，macOS 通过系统签名和 Squirrel 更新，Linux 使用 AppImage。Android 下载完成后复核摘要和已安装应用签名，由用户在系统界面完成安装。Android 调试包与未包含更新配置的桌面便携包提供手动安装。更新器只访问固定的项目发行源及 GitHub 授权的资产下载域名。应用服务器地址与更新源分开配置。

| 目标 | 发行附件，以 `<tag>` 表示含 v 前缀的标签 | 更新清单 |
| --- | --- | --- |
| Windows x64 | `Vivian-Windows-x64-<tag>.exe` | `latest.yml` 或 `beta.yml` |
| macOS x64、arm64 | `Vivian-macOS-<架构>-<tag>.dmg` 和同名 `.zip` | `latest-mac.yml` 或 `beta-mac.yml`，更新器按架构选择 ZIP |
| Linux x64 | `Vivian-Linux-x64-<tag>.AppImage` | `latest-linux.yml` 或 `beta-linux.yml` |
| Android | `Vivian-Android-<tag>.apk` 和 `Vivian-Android-<tag>.apk.sha256` | [GitHub Releases API](https://api.github.com/repos/CaiZongyuan/value-brand/releases)，摘要文件首列为 64 位十六进制 SHA-256 |

Windows 和 macOS 还发布同名 `.blockmap`。Android 的 `versionName` 与根版本一致，`versionCode = ((major × 100 + minor) × 100 + patch) × 1000 + build`。minor 和 patch 取 0 到 99，beta.N 使用 N（0 到 998），正式版使用 999，版本码须在 1 到 2100000000 内。例如 `0.3.0-beta.1 → 0.3.0 → 0.3.1-beta.1` 对应 `300001 → 300999 → 301001`。Android 通过摘要、包名、版本和签名校验后，由用户在系统安装器确认升级。

## 验收、暂停与恢复

用上一版正式安装包和上一版 beta 分别在「我的」检查更新。核对正式版过滤预发布，beta 能升到更高的候选版和正式版。检查无更新、说明和进度、手动及自动下载、断网后重试、损坏文件拒绝、取消安装后重新检查。确认重启或系统安装完成后，实例、账号、草稿和本机备注可继续使用。

缺少签名配置时按失败步骤列出的名称补齐，再从原标签运行记录重跑。若上传中断，核对并清理该次未公开的残缺草稿后重跑。保留上一个可用 Release 及附件。已公开版本出现问题时暂停继续发版，撤下问题发布并恢复上一版的 Latest 指向。以可用提交为基础修复，沿用签名并提高版本号，先演练再发布修复版，已升级用户通过正常更新路径安装。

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

macOS 的 Apple Silicon 目标将最后一个参数换成 `arm64`。Windows 打包后可运行 `pnpm exec electron scripts/release/worker-smoke.cjs`。Android 使用 `node apps/mobile/build.mjs debug :app:testDebugUnitTest` 和 `node scripts/release/android.mjs`。本地产物在 `scripts/release/out/parts/client-*`，集齐五个目录后运行 `node scripts/release/artifacts.mjs`，检查 `scripts/release/out/verified/`。
