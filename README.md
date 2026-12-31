<a id="value-brand"></a>
<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="products/fioly/desktop/linux-dark.png" />
    <img src="products/fioly/desktop/linux-light.png" width="80" height="80" alt="" />
  </picture>
  <br />fioly
</h1>

<p align="center"><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></p>

**Fioly** is a self-hosted AI assistant app built on the **Value Brand** template. Ask your assistant **Fio** to plan a trip on your phone, continue the conversation on your laptop and save the packing list for offline use. The server can run scheduled tasks even when both devices are offline.

[Download v0.7.0](#install-and-update) · [Run locally](#quick-start) · [Self-host](#deploy-and-customize) · [Use this template](https://github.com/CaiZongyuan/value-brand/generate)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/fioly-en-dark.webp" />
  <img src="docs/images/fioly-en-light.webp" width="100%" alt="Fioly 0.7.0 demo workspace with Fio, the garden home screen, recent topics and one follow-up awaiting review" />
</picture>

## Install and update

| Fioly v0.7.0 | Download |
| --- | --- |
| Android ARM64 | [APK](https://github.com/CaiZongyuan/value-brand/releases/download/v0.7.0/Vivian-Android-v0.7.0.apk) |
| Windows x64 | [Installer](https://github.com/CaiZongyuan/value-brand/releases/download/v0.7.0/Vivian-Windows-x64-v0.7.0.exe) |
| Linux x64 | [AppImage](https://github.com/CaiZongyuan/value-brand/releases/download/v0.7.0/Vivian-Linux-x64-v0.7.0.AppImage) |

[Release notes](https://github.com/CaiZongyuan/value-brand/releases/tag/v0.7.0) · [SHA-256 checksums](https://github.com/CaiZongyuan/value-brand/releases/download/v0.7.0/SHA256SUMS) · [Latest release](https://github.com/CaiZongyuan/value-brand/releases/latest)

**Upgrading from Vivian?** Open **Profile → Software updates** in an installed release. The files still start with `Vivian-` so older clients can find them. Fioly keeps the desktop data directory, Android package ID and custom assistant names. Portable desktop builds and Android debug builds require a manual install. [Updates and signing](docs/release.md#客户端更新行为)

**First launch.** Check the server address on the sign-in screen and use an account or invitation from that server. Web users open the server’s HTTPS address.

**Personal mode** connects directly to an OpenAI-compatible or Anthropic endpoint that accepts client requests. In this mode, chat history stays on your device and the API key stays in memory for the session.

macOS Intel and Apple Silicon builds passed the release rehearsal. Signed macOS releases are pending. [macOS build results](https://github.com/CaiZongyuan/value-brand/actions/runs/52904738593) · [iOS preview for Xcode](apps/mobile/ios/README.md)

## Meet Fioly

Ask Fio **“What should I pack for five days in Kyoto?”**

1. **Save the reply.** Select **Save to apps** below the checklist. In **Apps**, you can rename a list, edit up to 100 items and import or export JSON.
2. **Pack offline.** Open the saved list on the same device and tick off items. If an installed client starts offline with a valid saved session, select **Open on-device apps offline** on the sign-in screen.
3. **Share selected items.** On a server with sharing enabled, choose **Share list**. A **Template** lets a friend save their own copy. A **Snapshot** shows your progress at the time of sharing.

Anyone with the link who is signed in to the same server can open it for seven days. Revoke it under **Apps → List links**. Copies already saved by recipients stay on their devices.

| Where | What you can do |
| --- | --- |
| Assistant | Open the garden settings to combine a sky, landscapes and flowers. Use the bell to review approvals and return to the original task. |
| Messages | Invite a friend and an events assistant to a group. Select the assistant with @ to ask about tickets. |
| Services | Choose the summary, quotes and attachments to share with a human advisor. Review them before sending. |
| Profile | Manage memory, skills, voices, language and appearance. Administrators can manage membership, assign models and review attendance. |

Community administrators can also run a group poll, limit voting to checked-in attendees, show live totals and download the event report. [Community services](docs/PRODUCT.md#p7-高净值社群与管理面板)

## Quick start

Use Node.js 24.18 or later and pnpm 11. Start in the repository root.

~~~sh
pnpm install --frozen-lockfile
node scripts/setup.mjs
pnpm build
pnpm dev
~~~

Open [Fioly on localhost](http://127.0.0.1:4310). Choose **外观 · 中文 / EN → English**, select **User 1**, then **Sign in**. Send a message to see the development echo response. Try **Apps → New checklist** without a model key, or sign in as **User 2** in a separate browser profile to test an invitation. [Development accounts](docs/connection-and-auth.md#开发阶段用邮箱和密码)

The setup script creates `.env` on first run and preserves existing settings. Development mode serves the web client, API and SSE updates from one process and stores local data in `.data/`. For an older WebSocket client, set up a new working directory with `node scripts/setup.mjs --centrifugo` and start `docker compose up -d realtime`. With an existing pair of realtime secrets, use `docker compose --profile legacy-realtime up -d` to start both services.

### Connect a model

Stop the development server before switching providers. Choose one setup.

- **Existing Pi setup.** Run `pnpm dev:pi` to use the default custom provider from your Pi settings.
- **Direct connection.** In `.env`, set `MODEL_PROVIDER` to `openai` or `anthropic`. Set `MODEL_ID`, `MODEL_BASE_URL` and `MODEL_API_KEY`, then run `pnpm dev`. Image and PDF analysis requires a compatible public HTTPS endpoint.
- **New API gateway.** After connecting the gateway, configure channels, sync the catalog and assign models in **Admin → Model accounts**. [Gateway setup](docs/self-hosting.md#在-fioly-中配置-new-api) · [Model access and usage](packages/model-gateway/README.md)

Your chosen device performs web searches and reads public HTTPS pages. Connect a read-only MCP server in **Apps → Plugins on this device**. The credential stays in memory on that device. [Search and MCP](packages/files/README.md#设备上的搜索与-mcp)

## Choose where to run a task

In a private chat, open **Run on** to select this device, the server or another online device. The choice applies to new messages in this conversation for the current session. For example, to check tomorrow’s availability on your phone from your laptop, enable **Profile → Device and privacy → Accept tasks from my other devices** on the phone. Review the requested data there before sharing it.

In connected chats the instance handles model requests, metering, scheduling and message delivery. Web and mobile clients run the assistant loop in a Worker with temporary IndexedDB storage. Electron uses a utility process with SQLite. **Allow server handoff** lets eligible steps continue when a device leaves the foreground. Private data still requires approval on that device. A price watch uses the device chosen for the watch. Community ticket queries use a computer paired by an administrator. [Device pairing](docs/self-hosting.md#社群查票设备)

## Make the assistant yours

- **Profile** lets you change the assistant’s name, choose a companion and create skills such as **Morning brief** or **Weekend plans**. The optional [Bloub](https://github.com/meowsora/bloub) player loads on demand and supports reduced motion.
- **Advanced controls** let you select an assigned model, reasoning effort and tool connections. Administrators can enable them directly. On a member account, tap the version seven times in **Profile**. Under **Conversation display**, choose how to display thinking content and tool calls.
- **Context** opens from the usage meter or by sending `/context` on its own. Select a reply to inspect input, output and tool results by round. Search for `list_my_groups` after asking which groups you belong to. **Usage** shows estimates and provider measurements. **Manage** lets you limit history, pause memory or set a new starting point.
- **Admin → Model accounts** controls model access and monthly token limits for members, community assistants and operations. Zero stops new calls. New API tracks its own weighted balance and admission threshold. [Gateway billing](packages/new-api/README.md)

### Dictation and voice conversations

On a phone, hold the empty composer to speak. Release to send, slide up to cancel or right to edit. With an existing draft or attachment, releasing updates the draft. On desktop, hold the microphone or **Alt + S** to dictate. Tap the waveform in an empty composer to start a live call. Record audio attachments from the plus menu.

Fioly reads new private replies aloud by default. Use the speaker in the chat header to pause automatic playback. In **Profile → Voice and playback**, choose Katy or Rick, or use **Add voice** to record or upload audio up to 8 MiB. Review the first 20 seconds and transcript before saving. Custom voices are private to your account.

<details>
<summary>Set up local speech recognition and synthesis</summary>

Use HTTPS or loopback, allow microphone access and install a local voice for your language. During development the browser can use installed recognition packs. To bundle TinyASR, stage the WebAssembly build and language assets, then set `VALUE_BRAND_SPEECH_RUNTIME` to the Speech Runtime checkout before `pnpm build` or `pnpm web`. [Speech Runtime Web SDK](https://github.com/CaiZongyuan/speech-runtime/blob/7e5a5a0a9c91573349088c24c956029508fe37d6/docs/WEB.md#opt-in-tinyasr-recognition)

The Android release includes on-device synthesis. To serve NeuTTS Mini 1 to other clients, put `katy.wav`, `rick.wav` and their shared `transcript.txt` in the instance’s private `voices/` directory or set `VALUE_BRAND_VOICE_DIR`. In the model’s Python environment, run `python scripts/serve-neutts.py /path/to/neutts-mini-1/app.py`. Set `VALUE_BRAND_NEUTTS=1` before starting Fioly. The host accepts multipart requests at `http://127.0.0.1:7860/api/tts` and returns WAV. It sets `NEUTTS_MIXED_SPEECH=1` and prepares both presets at startup. Restart both services after replacing a preset. [Speech assets and licenses](docs/release.md#推出版本)

</details>

## Deploy and customize

On Linux amd64, prepare Docker and HTTPS. From the repository root, run `bash deploy/vivian.sh install` for stable or `bash deploy/vivian.sh install v0.7.0` for a specific release. Enter the public HTTPS origin and the first administrator’s email and password. New installations use built-in SSE when available. Older images such as v0.7.0 automatically start Centrifugo. If `bash deploy/vivian.sh status` shows `REALTIME=centrifugo`, proxy `/connection/websocket` to the WebSocket port (default 8000) alongside the app (default 4310). Run `bash deploy/vivian.sh update` to upgrade with the existing transport. [Self-hosting and recovery](docs/self-hosting.md) · [Server images](https://github.com/CaiZongyuan/value-brand/pkgs/container/value-brand)

For a production build from source, configure `.env` and reserve loopback port 4310. Build the app and initialize the first administrator on the persistent data volume before starting the service. You can add a model endpoint after verifying sign-in and messaging. [Compose setup](docs/self-hosting.md#从源码运行-compose) · [Authentication and realtime setup](packages/auth/README.md)

**Building your own app?** Use `MODULES=community` to load Fioly’s community services. For the base template, use `MODULES=empty` with a separate `DATA_DIR`. To ship your own clients, edit the blank product configuration and set `VALUE_BRAND_PRODUCT=blank` for every build step. [Product identity and signing](docs/release.md#选择构建产品) · [Module boundaries](docs/ARCHITECHTURE.md#a2-模块分工)

## Run a client

Build the web client first. Installed clients use the [configured server](products/vivian.json) and let you change the address on the sign-in screen.

| Platform | Local build |
| --- | --- |
| Web | `pnpm build` creates the static client served by Hono. Run `pnpm web` in a second terminal for hot reload. |
| Electron | Run `pnpm desktop`. For a portable Windows or Linux build, run `pnpm package:desktop`. On Windows, use `apps/desktop/out/Vivian/Fioly.exe --local-server` for local testing. |
| Android | Set `JAVA_HOME` to JDK 21 or Android Studio JBR and `ANDROID_HOME` to an SDK with API 37. Run `pnpm android`. On the emulator, enter `http://10.0.2.2:4310`. For a release build, run `node apps/mobile/build.mjs release` and sign it with your own certificate. |
| iOS preview | Run `pnpm ios` and open the [Xcode project](apps/mobile/ios/Vivian.xcodeproj) on a Mac. [Build and sign for iOS](apps/mobile/ios/README.md) |

<details>
<summary>Connect an Android phone over USB</summary>

Replace `SERIAL` with the ID from `adb devices`. Enter `http://127.0.0.1:4310` on the debug sign-in screen and restore the port mappings after reconnecting.

~~~sh
adb -s SERIAL install -r apps/mobile/android/app/build/outputs/apk/debug/app-debug.apk
adb -s SERIAL reverse tcp:4310 tcp:4310
adb -s SERIAL reverse tcp:8000 tcp:8000
~~~

</details>

On supported phones, **Profile → Health summary** lets you preview steps, distance and sleep from Health Connect or HealthKit. You choose which fields to add to a private draft. Manage local downloads under **Attachment cache on this device**. [Attachment storage and limits](packages/files/README.md)

### Use the CLI

~~~sh
pnpm fioly status
pnpm fioly devices --demo user1
pnpm fioly groups --demo user1
pnpm fioly tools --demo user1
pnpm fioly ask "How many groups have I joined?" --demo user1
pnpm fioly search "Node.js documentation" --demo user1
~~~

The last two commands send messages to your personal chat and need a real model. For an existing remote session, set `VIVIAN_SERVER` and `VIVIAN_TOKEN`. [CLI skill](.agents/skills/vivian/SKILL.md)

## Verify changes

~~~sh
pnpm typecheck
pnpm test
pnpm exec hono --help
pnpm exec hono request /api/health --trace
pnpm smoke
pnpm exec hono batch tests/light-app-shares.jsonl --compact
~~~

The Hono CLI creates a disposable database per invocation. Batch steps share one session. Use `CENTRIFUGO_TEST_DOCKER=1` to include the realtime container test. [Full CI checks](.github/workflows/ci.yml) · [Hono CLI](https://hono.dev/docs/agents/cli)

## Project guide

- [Product scope](docs/PRODUCT.md#p8-模板与版本范围) · [Acceptance checks](docs/PRODUCT.md#p9-验收时还要试什么) · [Architecture](docs/ARCHITECHTURE.md) · [Decisions](docs/adr/) · [Glossary](GLOSSARY.md)
- [Milestones](docs/development-plan.md) · [Client validation](docs/client-feasibility.md) · [Group chat regressions](docs/group-chat.md) · [Release process](docs/release.md)
- [Performance measurements](docs/performance.md) · `pnpm bench --samples 12 --desktop` measures the built client. `pnpm bench --samples 10 --pi` sends billable prompts to the configured provider.
- [Agent instructions](AGENTS.md) · [Skills](.agents/skills/) · [Claude skills](.claude/skills/) · [Skill versions](skills-lock.json)

Built with [UI SDK](https://ui-sdk.dev) and [Kubai Line icons](https://icons.kubai.design/). Photos from Unsplash · [Lake](https://images.unsplash.com/photo-1470770841072-f978cf4d019e) · [Gallery](https://images.unsplash.com/photo-1518998053901-5348d3961a04) · [License](https://unsplash.com/license).
