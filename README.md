# Value Brand

**English** · [简体中文](README.zh-CN.md)

A self-hosted personal agent template for Web, Electron and Android. Start a conversation on your phone, pick it up on your laptop, and let the server keep working when both devices are offline.

[Use this template](https://github.com/CaiZongyuan/value-brand/generate) · [Quick start](#quick-start) · [Architecture](docs/ARCHITECHTURE.md) · [Product](docs/PRODUCT.md)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="products/fioly/web/dark/icon-128.png" />
  <img src="products/fioly-web.png" width="72" height="72" alt="fioly" />
</picture>

## Meet Fioly

[Download Fioly for Windows, Linux or Android](https://github.com/CaiZongyuan/value-brand/releases/latest) · [Self-host the server](docs/self-hosting.md)

Vivian is now Fioly. Installers keep the `Vivian-` filename prefix so existing installations can find updates.

Fioly is the included community app. Its default assistant, Fio, can help a member choose an exhibition, coordinate with friends and pass a request to a human advisor. Switch off the community module to start with the personal assistant alone.

| In the app | Try it |
| --- | --- |
| Assistant | Ask for a quiet exhibition on Saturday. Open a new topic, check saved preferences and schedule a follow-up. |
| Apps | Save a checklist from a reply, edit it offline, and share a template or read-only progress snapshot with someone on the same server. |
| Messages | Invite a friend and an events assistant. Select the assistant with @ to ask a question. Other conversation stays quiet. |
| Services | Preview the summary, quotes and files an advisor will receive. Review the request before sending it. |
| Profile | Choose English or Simplified Chinese and a light, dark or system theme. Administrators also get attendance reports and a service inbox. |

<p align="center">
  <img width="31%" src="docs/images/ux-m2-profile.png" alt="Personal assistant and companion settings" />
  <img width="31%" src="docs/images/ux-m2-result.png" alt="Looking up group membership in a private chat" />
  <img width="31%" src="docs/images/ux-m2-insight.png" alt="Run details with context composition, usage and tool latency" />
</p>

## Quick start

Install Node.js 24.18+, pnpm 11 and Docker Compose. Run these commands from the repository root.

~~~sh
pnpm install --frozen-lockfile
node scripts/setup.mjs
docker compose up -d realtime
pnpm build
pnpm dev
~~~

Open [Fioly](http://127.0.0.1:4310). Choose **中文 / EN** to change the interface language. Select **User 1**, **User 2** or **Admin**, then **Sign in**. Use separate browser profiles to test a group invitation. [Development accounts](docs/connection-and-auth.md)

The setup script preserves existing settings in `.env`. A fresh installation uses a labeled echo model for testing login and message delivery. Local data lives in `.data/`. Docker runs Centrifugo for live updates. Hono serves the HTTP API and the built client, with SQLite and Pi Durable on the server.

### Connect a model

- **Local Pi configuration** — Start with `pnpm dev:pi` to read the default custom provider from your Pi settings. OpenAI-compatible and Anthropic Messages providers are supported.
- **Standalone server** — Set `MODEL_PROVIDER` to `openai` or `anthropic`, then supply `MODEL_ID`, `MODEL_BASE_URL` and `MODEL_API_KEY` in `.env` and start `pnpm dev`. Image and PDF understanding requires a compatible public HTTPS model endpoint.
- **Tools** — Web searches and page reads require public DNS resolution. For a read-only MCP connection, configure `MCP_URL`, `MCP_TOOLS` and optionally `MCP_TOKEN` on the server.

### Dictation and voice conversations

On phones, tap to type or hold the empty field to speak. Release to send, slide up to cancel or right to edit. With a draft or attachments, releasing only updates the draft. On desktop and non-touch web, hold the microphone or **Alt + S** to dictate and release to finish. Tap the shortcut to start and tap again to finish. The waveform in an empty composer opens the voice call screen with your companion, captions, mute and hang-up controls. Audio attachments are in the plus menu.

New replies to personal assistant messages sent in this window play aloud by default. Use the speaker in the chat header to toggle automatic playback. Open **Profile → Voice and playback** to choose Katy or Rick for reading and live calls. Select **Add voice** to record or upload up to 8 MiB of audio. Review the first 20 seconds and transcript, name the voice, then select **Save and use**. Custom voices are private to your account.

For optional NeuTTS Mini 1 playback, run a compatible service on the server host at `http://127.0.0.1:7860/api/tts` with `NEUTTS_MIXED_SPEECH=1` and set `VALUE_BRAND_NEUTTS=1` before starting Fioly. Provide `katy.wav`, `rick.wav` and their shared `transcript.txt` in the private `voices` subdirectory of the instance data directory or set `VALUE_BRAND_VOICE_DIR`. The server supplies the reference, transcript, language and text as multipart form data and receives WAV audio.

For the local Python host with mixed-language support, run `python scripts/serve-neutts.py /path/to/neutts-mini-1/app.py` from this project using that host's Python environment. It prepares Katy and Rick once at startup. Restart both services after replacing a preset. Custom voices stay request-scoped.

Use HTTPS or loopback with microphone access and a local synthesis voice for the interface language. The default client uses installed on-device browser recognition packs. To use TinyASR, prepare the WebAssembly build and Chinese or English assets, then set `VALUE_BRAND_SPEECH_RUNTIME` to the checkout root before running `pnpm build` or `pnpm web`. This includes the staged SDK and models in the client. Review the engine and model terms before distribution. [Web SDK setup](https://github.com/CaiZongyuan/speech-runtime/blob/7e5a5a0a9c91573349088c24c956029508fe37d6/docs/WEB.md#opt-in-tinyasr-recognition)

## Choose where to run a task

1. **New topic** opens a blank chat immediately. The assistant names it in its first response. Personal chats and topics default to the current client on supported devices.
2. To receive tasks from another device, enable **Accept tasks from my other devices** under **Profile → Device and privacy**. In the composer, open **Run on** to choose the server, this device or another online device. The choice applies to new messages in that conversation for the current app session.
3. Ask for the local time, a private note or an available slot. For example, send “Which times are busy on my phone tomorrow?” A desktop can also read an approved text file. Review the data on the receiving device and confirm what to send.

The device runs the Pi loop. Model calls still require network access to the server, which enforces access, metering and message delivery. Web and Android use a Worker and temporary IndexedDB storage. Electron uses a short-lived utility process with SQLite. Device notes live separately in local storage. **Allow server handoff** lets the server continue eligible steps after the receiving app leaves the foreground. Unconfirmed private data requires the original device. Group chat, operations and scheduled work run on the server. [Execution plan and limits](docs/m3-plan.md)

## Install and update

Fioly ships from this repository. Desktop and Android release builds show a notice when an update is available. For a standalone conversation, open **Personal mode** on the sign-in page or in your profile. Choose a provider that supports client requests, enter a model and supply your own session-only API key. Personal history stays on this device. Manage downloaded copies under **Attachment cache on this device**. [Attachment storage and limits](packages/files/README.md)

[GitHub Releases](https://github.com/CaiZongyuan/value-brand/releases) distributes Windows x64 installers, macOS Intel and Apple Silicon disk images, Linux x64 AppImages and Android APKs. The [release workflow](https://github.com/CaiZongyuan/value-brand/actions/workflows/release.yml) can also produce test builds. Open **Profile → Software updates** in an installed release to check or enable automatic downloads. Installation requires confirmation. Portable desktop builds and Android debug builds use manual installation. [Tags, signing, channels and rollback](docs/release.md)

## Make the assistant yours

Open **Profile** to pick a companion, or create a skill from **Morning brief**, **Source check** or **Weekend plans**. The optional [Bloub](https://github.com/meowsora/bloub) player loads on demand. With reduced motion, the companion uses a still portrait.

In **Profile → Preferences**, administrators can enable **Advanced controls** directly. On a personal account, tap the version seven times. Choose an assigned model and reasoning effort for the next run or check **Tool connections**. The server enforces model access.

- **Conversation display** lets you hide, fold or open thinking content and tool calls independently. Both start folded. Choose **Open** to follow the text your model returns in private conversations. Summaries, protected content and missing text are labeled. Display choices apply to this account and server on this device.
- **Context** opens from the meter or by sending `/context` on its own. In your main chat and topics, **Content** opens first. Select a request and search its instructions, input, model output, tool definitions, arguments and results. Try `list_my_groups` after asking how many groups you belong to. **Usage** shows estimates and provider measurements. **Manage** changes the history limit, pauses memory access or sets a new starting point.
- **Follow-ups** opens from the bell in a private assistant chat. Review approvals, issues, upcoming deadlines and today’s tasks, then jump to the original conversation or task.

In **Admin → Model accounts**, set allowed models and a monthly token limit for each person, the community or operations. A limit of zero stops new calls. The optional New API gateway reports its own weighted balance. Configure an admission threshold for the deployed channel. The gateway can charge more than a low remaining balance. [Model access](packages/model-gateway/README.md) · [Gateway integration and settlement tests](packages/new-api/README.md)

### Use the CLI

~~~sh
pnpm fioly status
pnpm fioly devices --demo user1
pnpm fioly groups --demo user1
pnpm fioly tools --demo user1
pnpm fioly ask "How many groups have I joined?" --demo user1
pnpm fioly search "Node.js documentation" --demo user1
~~~

Use a real model for assistant queries. The last two commands write messages to the account’s personal chat. Use `VIVIAN_SERVER` and `VIVIAN_TOKEN` for an existing remote session. Search uses Bing and DuckDuckGo. MCP is opt-in and restricted to allowlisted read-only tools. [CLI skill](.agents/skills/vivian/SKILL.md) · [Search and MCP](packages/files/README.md)

## Run a client

| Platform | Build and connect |
| --- | --- |
| Web | `pnpm build` creates the static client served by Hono. For hot reload, run `pnpm web` in a second terminal. |
| Electron | After the web build, run `pnpm desktop`. Package with `node apps/desktop/package.mjs`. On Windows, launch `apps/desktop/out/Vivian/Fioly.exe --local-server` for local testing or enter a remote HTTPS address on the sign-in page. |
| Android | Set `JAVA_HOME` to JDK 21 or Android Studio JBR and `ANDROID_HOME` to an Android SDK with API 37. After the web build, run `pnpm android`. Fioly starts with the [configured server](products/vivian.json). Enter `http://10.0.2.2:4310` on the emulator to test a local server. For release builds, run `node apps/mobile/build.mjs release` and sign with your own certificate. |
| iOS preview | Run `node apps/mobile/ios.mjs` after the web build and open the [Xcode project](apps/mobile/ios/Vivian.xcodeproj) on a Mac. Compilation, signing and device testing are pending. [iOS guide](apps/mobile/ios/README.md) |

On supported phones, open **Profile → Health summary** to select steps, walking distance or sleep. Review the selected fields, add them to a private draft and send when ready. Android uses Health Connect and iOS uses HealthKit.

For a USB-connected phone, replace `SERIAL` with the device ID from `adb devices`. Enter `http://127.0.0.1:4310` on the debug sign-in screen. Restore the two reverse ports after reconnecting the cable.

~~~sh
adb -s SERIAL install -r apps/mobile/android/app/build/outputs/apk/debug/app-debug.apk
adb -s SERIAL reverse tcp:4310 tcp:4310
adb -s SERIAL reverse tcp:8000 tcp:8000
~~~

## Deploy and customize

For a published Linux amd64 release, run `bash deploy/vivian.sh install` from this repository. Set up HTTPS and enter the initial administrator credentials when prompted. Run `bash deploy/vivian.sh update` to upgrade to the latest stable version. [Installation, backups and rollback](docs/self-hosting.md)

On a host with a configured `.env` and port 4310 available, run `docker compose up --build -d --wait`. Use a model endpoint reachable from the container. Production requires a separate persistent volume, `NODE_ENV=production`, a public HTTPS origin, trusted client origins and an initial administrator. [Authentication and realtime configuration](packages/auth/README.md)

Choose `MODULES=community` for Fioly or `MODULES=empty` with a separate `DATA_DIR` for the base template. A new domain can bring its own pages, tools, content and reporting. [Module boundaries](docs/ARCHITECHTURE.md#a2-模块分工)

## Verify changes

~~~sh
pnpm typecheck
pnpm test
pnpm exec hono --help
pnpm exec hono routes
pnpm exec hono request /api/health --trace
pnpm exec hono batch tests/smoke.jsonl --compact
pnpm exec hono batch tests/agent-controls.jsonl --compact
pnpm exec hono batch tests/device-smoke.jsonl --compact
pnpm exec hono snapshot --status-only
pnpm bench --samples 12 --desktop
~~~

Set `CENTRIFUGO_TEST_DOCKER=1` for container tests. Each Hono CLI invocation starts with a disposable database. Batch steps share one session and dataset. [Hono CLI](https://hono.dev/docs/agents/cli)

## Project guide

Run `pnpm bench --samples 10 --pi` to measure the configured local provider on a disposable account. This sends real, billable short prompts. [Benchmark results and method](docs/performance.md)

- [Product rules](docs/PRODUCT.md) · [Architecture](docs/ARCHITECHTURE.md) · [Decisions](docs/adr/) · [Glossary](GLOSSARY.md)
- [Milestones and acceptance](docs/development-plan.md) · [Client validation](docs/client-feasibility.md) · [Group chat regressions](docs/group-chat.md)
- [Agent instructions](AGENTS.md) · [Skills](.agents/skills/) · [Claude skills](.claude/skills/) · [Skill versions](skills-lock.json)

The UI uses [UI SDK](https://ui-sdk.dev) and animated [Kubai Line icons](https://icons.kubai.design/). Photography from Unsplash — [lake](https://images.unsplash.com/photo-1470770841072-f978cf4d019e) · [gallery](https://images.unsplash.com/photo-1518998053901-5348d3961a04) · [license](https://unsplash.com/license).
