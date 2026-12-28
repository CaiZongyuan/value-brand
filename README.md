# Value Brand

**English** · [简体中文](README.zh-CN.md)

A self-hosted personal agent template for Web, Electron and Android. Start a conversation on your phone, pick it up on your laptop, and let the server keep working when both devices are offline.

[Use this template](https://github.com/CaiZongyuan/value-brand/generate) · [Quick start](#quick-start) · [Architecture](docs/ARCHITECHTURE.md) · [Product](docs/PRODUCT.md)

![Vivian in dark mode on desktop, using a demo account](docs/images/vivian.png)

## Meet Vivian

Vivian is the included community concierge. She can help a member choose an exhibition, coordinate with friends and pass a request to a human advisor. Switch off the community module to start with the personal assistant alone.

| In the app | Try it |
| --- | --- |
| Assistant | Ask for a quiet exhibition on Saturday. Open a new topic, check saved preferences and schedule a follow-up. |
| Messages | Invite a friend and an events assistant. Select the assistant with @ to ask a question. Other conversation stays quiet. |
| Services | Preview the summary, quotes and files an advisor will receive. Review the request before sending it. |
| Profile | Choose English or Simplified Chinese and a light, dark or system theme. Administrators also get attendance reports and a service inbox. |

## Quick start

Install Node.js 24.18+, pnpm 11 and Docker Compose. Run these commands from the repository root.

~~~sh
pnpm install --frozen-lockfile
node scripts/setup.mjs
docker compose up -d realtime
pnpm build
pnpm dev
~~~

Open [Vivian](http://127.0.0.1:4310). Choose **中文 / EN** to change the interface language. Select **User 1**, **User 2** or **Admin**, then **Sign in**. Use separate browser profiles to test a group invitation. [Development accounts](docs/connection-and-auth.md)

The setup script preserves existing settings in `.env`. A fresh installation uses a labeled echo model for testing login and message delivery. Local data lives in `.data/`. Docker runs Centrifugo for live updates. Hono serves the HTTP API and the built client, with SQLite and Pi Durable on the server.

### Connect a model

- **Local Pi configuration** — Start with `pnpm dev:pi` to read the default custom provider from your Pi settings. OpenAI-compatible and Anthropic Messages providers are supported.
- **Standalone server** — Set `MODEL_PROVIDER` to `openai` or `anthropic`, then supply `MODEL_ID`, `MODEL_BASE_URL` and `MODEL_API_KEY` in `.env` and start `pnpm dev`. Image and PDF understanding requires a compatible public HTTPS model endpoint.
- **Tools** — Web searches and page reads require public DNS resolution. For a read-only MCP connection, configure `MCP_URL`, `MCP_TOOLS` and optionally `MCP_TOKEN` on the server.

## Run a client

| Platform | Build and connect |
| --- | --- |
| Web | `pnpm build` creates the static client served by Hono. For hot reload, run `pnpm web` in a second terminal. |
| Electron | After the web build, run `pnpm desktop`. Package with `node apps/desktop/package.mjs`. On Windows, launch `apps/desktop/out/Vivian/Vivian.exe --local-server` for local testing or enter a remote HTTPS address on the sign-in page. |
| Android | Set `JAVA_HOME` to JDK 21 or Android Studio JBR and `ANDROID_HOME` to an Android SDK with API 37. After the web build, run `pnpm android`. The emulator uses `http://10.0.2.2:4310` by default. For release builds, run `node apps/mobile/build.mjs release` and sign with your own certificate. |

For a USB-connected phone, replace `SERIAL` with the device ID from `adb devices`. Enter `http://127.0.0.1:4310` on the debug sign-in screen. Restore the two reverse ports after reconnecting the cable.

~~~sh
adb -s SERIAL install -r apps/mobile/android/app/build/outputs/apk/debug/app-debug.apk
adb -s SERIAL reverse tcp:4310 tcp:4310
adb -s SERIAL reverse tcp:8000 tcp:8000
~~~

## Deploy and customize

On a host with a configured `.env` and port 4310 available, run `docker compose up --build -d --wait`. Use a model endpoint reachable from the container. Production requires a separate persistent volume, `NODE_ENV=production`, a public HTTPS origin, trusted client origins and an initial administrator. [Authentication and realtime configuration](packages/auth/README.md)

Choose `MODULES=community` for Vivian or `MODULES=empty` with a separate `DATA_DIR` for the base template. A new domain can bring its own pages, tools, content and reporting. [Module boundaries](docs/ARCHITECHTURE.md#a2-模块分工)

## Verify changes

~~~sh
pnpm typecheck
pnpm test
pnpm exec hono --help
pnpm exec hono routes
pnpm exec hono request /api/health --trace
pnpm exec hono batch tests/smoke.jsonl --compact
pnpm exec hono snapshot --status-only
~~~

Set `CENTRIFUGO_TEST_DOCKER=1` for container tests. Each Hono CLI invocation starts with a disposable database. Batch steps share one session and dataset. [Hono CLI](https://hono.dev/docs/agents/cli)

## Project guide

- [Product rules](docs/PRODUCT.md) · [Architecture](docs/ARCHITECHTURE.md) · [Decisions](docs/adr/) · [Glossary](GLOSSARY.md)
- [Milestones and acceptance](docs/development-plan.md) · [Client validation](docs/client-feasibility.md) · [Group chat regressions](docs/group-chat.md)
- [Agent instructions](AGENTS.md) · [Skills](.agents/skills/) · [Claude skills](.claude/skills/) · [Skill versions](skills-lock.json)

The UI uses [UI SDK](https://ui-sdk.dev) and animated [Kubai Line icons](https://icons.kubai.design/). Photography from Unsplash — [lake](https://images.unsplash.com/photo-1470770841072-f978cf4d019e) · [gallery](https://images.unsplash.com/photo-1518998053901-5348d3961a04) · [license](https://unsplash.com/license).
