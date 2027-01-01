<a id="value-brand"></a>
<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="products/fioly/desktop/linux-dark.png" />
    <img src="products/fioly/desktop/linux-light.png" width="80" height="80" alt="" />
  </picture>
  <br />fioly
</h1>

<p align="center"><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></p>

<p align="center">
  A self-hosted AI assistant, human + agent messenger, and local-first mini-app platform built on the <strong>Value Brand</strong> white-label template.<br />
  <strong>Rust/Axum control plane · Private Node/Hono AI runtime · Embedded SQLite WAL · Built-in SSE · Web, Desktop, Android &amp; iOS</strong>
</p>

<p align="center">
  <a href="#why-fioly">Why Fioly</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#performance-benchmarks">Benchmarks</a> ·
  <a href="#install-and-update">Download v0.7.0</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#deploy-and-customize">Self-Host</a> ·
  <a href="https://github.com/CaiZongyuan/value-brand/generate">Use This Template</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/fioly-en-dark.webp" />
  <img src="docs/images/fioly-en-light.webp" width="100%" alt="Fioly workspace with Fio, the daylight garden home screen, recent topics and one follow-up awaiting review" />
</picture>

Ask your assistant **Fio** to plan a trip on your phone, turn the reply into an offline checklist or an interactive expense tracker in one tap, continue the conversation on your laptop, invite friends and specialized assistants into a group chat, or fork the template to ship your own branded product.

> **Release vs. `main` note:** Prebuilt release downloads below point to the latest tagged release (`v0.7.0`). The Rust/Axum hybrid control plane, built-in SSE default, Jetpack Compose / SwiftUI native previews, and benchmark gains below are live on `main` and verified in the [Audit-4 engineering report](docs/audit-4.md).

---

## Why Fioly

Most self-hosted AI wrappers are either fragile single-tab chat UIs or sprawling microservice stacks demanding Redis, PostgreSQL, message brokers, and gigabytes of RAM. **Fioly / Value Brand** is engineered for real daily use on a single modest server while keeping private data on your own devices:

| Benefit | What you actually get |
| --- | --- |
| **~116 MiB single-box stack — zero external DB or broker** | Embedded **SQLite WAL** + built-in **SSE** replace Centrifugo, Redis, and external databases. A full HTTPS-fronted community instance holds steady at **115.8 MiB RAM** and **1.85% of one CPU core** at 10 RPS — **42.4% less memory** than `v0.7.0`. |
| **Core chat & data survive AI runtime restarts** | **Rust/Axum** serves sign-in, sync, SSE push, human DMs/groups, local attachments, and collaborative lists directly on SQLite WAL. If the Node AI worker restarts or models are disabled, people still sign in, chat, and edit lists without interruption. |
| **AI that creates offline-first local apps** | Generate checklists, travel ledgers, or multi-file React/TSX mini-apps inline in chat, try them immediately, save with trial data preserved, and use them **offline at zero cloud cost**. Share 7-day links, real-time collaborative spaces, or selective cross-device sync only when you opt in. |
| **Multi-device execution with local privacy approvals** | Web search, read-only MCP servers (tokens kept in memory only), device calendar, desktop files, and health previews run on **your authorized device** — never forcing personal credentials or private files onto a third-party cloud. |
| **Human + AI group chat with strict boundaries** | Assistants stay quiet during human conversation and wake only on structured `@mention` or direct reply. Membership-epoch visibility prevents leaked history across joins/leaves, while personal, community, and operations model budgets remain strictly separated. |
| **On-device speech & calm craft UI** | Offline TinyASR dictation and on-device Android Q8 NeuTTS Mini 1 synthesis (821 ms repeat streaming playback), paired with an interactive daylight garden that auto-pauses after 20 s (**0.04% idle CPU**) and honors reduced motion. |
| **Turnkey white-label template** | Run Fioly's full community suite (`MODULES=community`), start from a clean slate (`MODULES=empty`), or rebrand the entire Web/Electron/Android/iOS toolchain (`VALUE_BRAND_PRODUCT=blank`) with one-command Docker deploy, backup, and auto-rollback. |

---

## Architecture

Fioly uses a **hybrid single-box architecture** designed around three invariants: **(1)** low-latency, high-concurrency state stays in Rust on embedded SQLite WAL; **(2)** AI orchestration, model adapters, and domain plugins stay isolated in a private Node/Hono worker; and **(3)** sensitive external tools execute on user-authorized client devices ([ADR 0019](docs/adr/0019-axum-control-plane.md), [ADR 0023](docs/adr/0023-client-tools.md), [ADR 0025](docs/adr/0025-optional-postgresql.md)).

```mermaid
flowchart LR
  subgraph Clients["Clients (Shared TS Core + Native Shells)"]
    Web["Web App (React 19 + Worker + IndexedDB)"]
    Desktop["Electron Desktop (Utility Process + Local SQLite)"]
    Mobile["Android / iOS (Capacitor + Compose / SwiftUI Preview)"]
    Guard["Community Guard Device (Paired Admin Host)"]
  end

  subgraph Server["Single-Box Server Instance (Port 4310)"]
    Axum["Rust / Axum Control Plane (Auth, Sync, Built-in SSE, Human Chat, Spaces, Local Files)"]
    Node["Private Loopback Node / Hono Worker (Pi Durable, Multi-Channel Models, Scheduler, S3, Modules)"]
    SQLite[("Embedded SQLite WAL (app.sqlite + Pi State + Local Volume)")]
  end

  subgraph Optional["Optional Add-ons (Opt-in Only)"]
    Models["OpenAI / Anthropic Direct Channels"]
    NewAPI["New API Gateway (Optional)"]
    S3["RustFS / S3 Object Storage (Optional)"]
  end

  Clients -->|"HTTPS + Built-in SSE"| Axum
  Axum <-->|"Direct WAL Read/Write"| SQLite
  Axum <-->|"Loopback Proxy + Auto-Restart"| Node
  Node <-->|"Migrations, AI & Billing Ledger"| SQLite
  Node --> Models
  Node -.-> NewAPI
  Node -.-> S3
```

### Runtime & Responsibility Split

| Layer | Technology | Owns | Fault & Escape Boundary |
| --- | --- | --- | --- |
| **Control Plane** ([`crates/control-plane`](crates/control-plane/)) | Rust 2024, Axum 0.8, Tokio, bundled `rusqlite` | Login/logout, invites, `/api/me`, `/api/sync`, built-in SSE (`/api/realtime/events`), `/api/health` & `/api/ready`, human DMs/groups, read receipts, collaborative light-app spaces (CAS), local file attachments | Continues serving core messaging, sync, and lists if the private Node worker crashes; supervises Node with 1–30 s backoff. Set `VALUE_BRAND_SPACE_WRITER=hono` to roll back to single-process Hono on the same `app.sqlite`. |
| **AI & Domain Runtime** (`apps/server`, `packages/`, `modules/`) | Node.js 24, Hono 5, Better Auth, Pi Durable / Pi AI | Schema bootstrap, static web bundle, mixed human+AI rooms, Pi agent loop, multi-channel direct model routing & optional New API settlement, scheduled plans, S3/RustFS storage, community services (`modules/community`) | Bound to ephemeral loopback only; never exposed directly in `--instance` container deployments. |
| **Storage** ([ADR 0025](docs/adr/0025-optional-postgresql.md)) | **SQLite WAL** (default) + optional S3/RustFS | Single-file ACID persistence (`BEGIN IMMEDIATE`), Pi execution store, attachment metadata | Deliberately retains SQLite WAL after isolated PG 17 benchmarking showed lower operational complexity and faster median writes for single-box deployments; PostgreSQL deferred. |
| **Realtime Push** ([ADR 0021](docs/adr/0021-independent-instance.md)) | **Built-in SSE** (default) | Minimal `{seq}` change hints with ~15 s heartbeats; clients fetch authorized deltas via cursor (`GET /api/sync?after=...`) | Zero-connection idle stops sampling; legacy Centrifugo WebSocket auto-enabled only for older server images (`v0.7.0`) or explicit `--centrifugo` compatibility. |
| **Sandboxed Apps & Client Tools** ([ADR 0017](docs/adr/0017-widget-runtime.md), [ADR 0020](docs/adr/0020-app-contract-and-renderers.md), [ADR 0023](docs/adr/0023-client-tools.md)) | QuickJS WASM, `esbuild-wasm`, Web Worker / Utility Process | HTML light widgets (`128 KiB` source / `64 KiB` state / `8 MiB` heap / `200 ms` limit), multi-file React/TSX projects (up to 48 files in opaque-origin `iframe` or bridge-less mobile WebView), local web search, read-only HTTP MCP, calendar/files/health previews | Zero server compute or model calls for daily app usage; private device tools require explicit per-action approval on the owning device. |
| **Mobile Native Layer** ([ADR 0018](docs/adr/0018-native-mobile.md)) | Capacitor 9.2 + Jetpack Compose (Android) / SwiftUI (iOS) | Standard release uses Capacitor WebView + native Keystore/Keychain, Kotlin/Swift calendar, Health Connect/HealthKit, and on-device JNI NeuTTS; **Native Preview** (`VITE_NATIVE_CHAT=1`) renders garden, chat, composer, checklists, voice calls, and navigation natively backed by native SQLite drafts/cursors | Shares auth, sync, and app contracts (`packages/contracts`) across all four platforms. |

Deep dives: [Runtime Topology & Route Ownership](docs/audit-4/architecture.md) · [Full Architecture Specification](docs/ARCHITECHTURE.md) · [Architecture Decision Records](docs/adr/)

---

## Performance Benchmarks

All server comparisons below are **reproducible, paired, same-host measurements** from [Audit-4 Performance](docs/audit-4/performance.md) and [466 raw CSV metrics](docs/audit-4/measurements.csv) (Docker Desktop / WSL2 Linux x86_64, Intel i7-12700H, NVMe, 4 vCPU / 4 GiB stack quota, 3-round medians across 87 fresh volumes and 587,490 timed requests), plus post-audit client bundle measurements on `main`.

### 1. Full Stack: `v0.7.0` (Hono + Centrifugo) vs. Refactored `main` (Axum + Node + SSE)

Community template behind same-host Caddy 2 HTTPS, 5-minute steady load at 10 RPS mixed reads:

| Metric (3-round median) | `v0.7.0` (Hono + Centrifugo + Caddy) | Refactored `main` (Axum + Node + SSE + Caddy) | Improvement |
| --- | ---: | ---: | ---: |
| **Idle working set** (`current - inactive_file`) | 151.77 MiB | **113.02 MiB** | **−25.5%** |
| **Steady-state working set** (10 RPS, 5 min) | 201.19 MiB | **115.83 MiB** | **−42.4%** |
| **Steady-state CPU** (single-core %) | 4.14% | **1.85%** | **−55.3%** |
| **Peak working set** (burst max) | 322.95 MiB | **193.19 MiB** | **−40.2%** |
| **10 RPS mixed read P50 / P95 / P99** | 3.35 / 5.09 / 6.54 ms | **1.71 / 2.77 / 3.69 ms** | **−45.6% P95** |
| **Human DM write P95** | 8.21 ms | **5.40 ms** | **−34.2%** |
| **16-concurrency read throughput** | 742.4 RPS | **1,938.3 RPS** | **+161.1%** |
| **16-concurrency read P95** | 33.93 ms | **15.02 ms** | **−55.7%** |
| **1 MiB upload / 8 MiB download / Range P95** | 54.63 / 64.47 / 26.29 ms | **19.58 / 32.11 / 10.37 ms** | **−50% to −64%** |
| **Errors / OOM kills / Swap** | 0 / 0 / 0 | **0 / 0 / 0** | — |

<details>
<summary>Where the savings come from (component breakdown, stress tests, SQLite vs. PostgreSQL &amp; caveats)</summary>

- **Component decomposition (intranet HTTP, no Caddy, Community):**
  - `v0.7.0` Hono + Centrifugo: `133.25 MiB` idle / `181.08 MiB` steady / `4.41 ms` read P95
  - Hono + built-in SSE (removing Centrifugo): `94.87 MiB` idle / `141.12 MiB` steady (`−43 MiB` idle)
  - **Axum + private Node + built-in SSE**: **`90.93 MiB` idle / `93.17 MiB` steady / `2.52 ms` read P95 / `1.24%` CPU** (Blank template: `91.00 / 93.20 MiB`).
- **Optional add-on footprint** ([`tests/optional-stack`](tests/optional-stack/README.md)): Adding New API costs **+63 MiB** idle RAM; adding private RustFS S3 costs **+54–59 MiB** idle RAM.
- **Long connections & burst tasks:**
  - **1,000 concurrent SSE reconnects** (catching up 3 missed messages each): **`1,376 ms` P95** across 6,000/6,000 reconnects with **0 failures**; live change hint delivery **`173 ms` P95**.
  - **840 simulated AI tasks** (10 / 30 / 100 concurrent × 3 rounds × 2 templates): **840/840 passed** with zero duplicate settlement on immediate-stop retries (10-task delivery P95 `790 ms`; 30-task `1,711 ms`; 100-task `6,674 ms`, peak RAM `493–519 MiB`).
  - **1,000 idle shared family lists** (20 items, 3 members each): **`+1.03 MiB` RSS delta**, **`0.00%` CPU delta**, **`+3.73 MiB` disk** ([`tests/list-budget`](tests/list-budget/README.md)).
  - **Health check under 1.5 s external SQLite write lock:** dropped from `~1.07 s` to **`2.3–2.9 ms`**.
  - **500-user roster listing:** dropped from `1,001` scans (`333–398 ms`) to **`1` scan (`20–30 ms`)**.
- **Why SQLite WAL stayed default ([ADR 0025](docs/adr/0025-optional-postgresql.md)):** Across 15,600 timed writes in an isolated lease/list benchmark, **SQLite WAL** (`BEGIN IMMEDIATE`, `FULL` sync) sustained **352–771 writes/s** (4 concurrent writers, P95 `1.80–7.36 ms`) and **719–1,022 writes/s** serialized, compared to **124–897 writes/s** (P95 `7.12–67.11 ms`) on local loopback **PostgreSQL 17** (+26–27 MiB extra container).
- **Honest caveats:** At **64 concurrent readers**, Axum's single-mutex SQLite pool cuts P95 by 66% (`103.3 → 35.0 ms`) while P99 tail latency rises (`472 → 739 ms`) — a dedicated Rust read-only connection pool is tracked in [#3](https://github.com/CaiZongyuan/value-brand/issues/3). Light-load 512 MiB container tests pass (0 OOM), but 100-task AI bursts peak near `519 MiB`; we recommend ≥ 1–2 GiB RAM for production.

</details>

### 2. Client, UI & On-Device Speech Performance

| Area | Metric | Result | Source |
| --- | --- | --- | --- |
| **Web initial bundle** | Entry JS + CSS gzip (after lazy-splitting `PersonalMode`, `runner.ts` & legacy `centrifuge`) | **`207.8 KB`** (down **−43.1%** from `365.4 KB` pre-split; lower than `v0.7.0`'s `233.5 KB`) | `pnpm build` on `main` |
| **Electron Desktop** | Launch to visible sign-in input (3-round median) | **`491 ms`** (renderer FCP `668 ms`) | [Delivery report](docs/audit-4/delivery.md) |
| **Interactive Garden** | vs. Video Garden (Electron, Windows i7-12700H) | Idle RAM **`244 MiB`** (**−50.1%**), Idle CPU **`0.04%`** (**−93.0%**, pauses after 20 s) | [Performance log](docs/performance.md) |
| **Incremental Sync** | First-minute idle `/api/sync` calls / 100-msg tail payload | **15 → 2 requests (−86.7%)** · **41.6 KB → 1.26 KB (−97.0%)** | [Performance log](docs/performance.md) |
| **Android Streaming Voice** | Offline TinyASR + on-device Q8 NeuTTS (`v0.5.0-beta.1` → streaming) | Repeat playback **`2,153 → 821 ms` (−61.9%)** · End-to-reply **`6,584 → 3,687 ms` (−44.0%)** | [Performance log](docs/performance.md) |
| **Self-Host Setup** | Fresh Docker install → 2nd user bidirectional chat + reconnect catch-up | **`≤ 57.1 s`** (Community) · **`≤ 29.6 s`** (Blank) · Auto-rollback **`≤ 23.1 s`** | [Delivery report](docs/audit-4/delivery.md) |

Re-run client benchmarks locally with `pnpm bench --samples 12 --desktop` (or `--pi` for live model calls) and server suites under [`tests/benchmark/`](tests/benchmark/).

---

## Install and update

| Fioly v0.7.0 (Latest Tagged Release) | Download |
| --- | --- |
| Android ARM64 | [APK](https://github.com/CaiZongyuan/value-brand/releases/download/v0.7.0/Vivian-Android-v0.7.0.apk) |
| Windows x64 | [Installer](https://github.com/CaiZongyuan/value-brand/releases/download/v0.7.0/Vivian-Windows-x64-v0.7.0.exe) |
| Linux x64 | [AppImage](https://github.com/CaiZongyuan/value-brand/releases/download/v0.7.0/Vivian-Linux-x64-v0.7.0.AppImage) |

[Release notes](https://github.com/CaiZongyuan/value-brand/releases/tag/v0.7.0) · [SHA-256 checksums](https://github.com/CaiZongyuan/value-brand/releases/download/v0.7.0/SHA256SUMS) · [Latest release](https://github.com/CaiZongyuan/value-brand/releases/latest)

**Upgrading from Vivian?** Open **Profile → Software updates** in an installed release. Release filenames keep the `Vivian-` prefix so older clients discover updates automatically, while preserving your desktop data directory, Android package ID, and custom assistant names. Portable desktop builds and Android debug/preview builds require a manual install. [Updates and signing](docs/release.md#客户端更新行为)

**First launch.** Check the server address on the sign-in screen and sign in with an account or invitation from that server (Web users open the instance HTTPS URL directly).

**Personal mode** connects directly from your device to any client-accessible OpenAI-compatible or Anthropic endpoint — chat history stays local and the API key stays in memory for the session only.

macOS Intel and Apple Silicon builds passed release rehearsal (Apple signing/notarization pending). [macOS build results](https://github.com/CaiZongyuan/value-brand/actions/runs/52904738593) · [iOS preview for Xcode](apps/mobile/ios/README.md)

---

## Meet Fioly

### Turn replies into local-first apps

Ask Fio **“What should I pack for five days in Kyoto?”** or **“Build a shared travel expense ledger for two people.”**

1. **Try inline & save atomically.** Interact with the generated checklist, HTML widget (QuickJS WASM), or React/TSX mini-app directly inside the conversation. Clicking **Save to apps** preserves your trial data in local storage with up to 12 retained versions and JSON import/export.
2. **Use completely offline.** Open saved lists and apps on-device with zero server requests. If an installed client starts offline with a valid saved session, choose **Open on-device apps offline** on the sign-in screen.
3. **Opt in to sharing, collaboration, or sync.**
   - **7-day links:** Share a **Template** (friends save their own copy) or **Snapshot** (shows progress at share time), revocable anytime under **Apps → List links**.
   - **Collaborative Spaces:** Edit shared family or team lists in real time with CAS conflict merging and instant member revocation.
   - **Personal Sync:** Independently opt in to syncing app versions, usage data, or development history across your own devices.

### Four everyday flows

| Area | What you can try |
| --- | --- |
| **Assistant** | Open garden settings to layer skies, landscapes, and flowers. Use the bell to review device or tool approvals and jump back to the originating task. |
| **Messages** | Invite friends and specialized assistants to a group; `@mention` an assistant to query tickets or summarize discussions within your membership window. |
| **Services** | Book coach appointments with transaction-verified confirmation or hand off curated summaries, quotes, and attachments to a human advisor. |
| **Profile** | Customize assistant name, memory, skills, voices, language, and appearance. Admins manage memberships (Free / VIP / VIP Pro), multi-channel models, polls, event check-ins, and reports. |

[Community services & admin panel](docs/PRODUCT.md#p7-高净值社群与管理面板)

---

## Quick start

Use **Node.js 24.18+** and **pnpm 11** (plus Rust via [huacnlee/cargo](https://huacnlee.github.io/cargo/) or standard Cargo if running the Rust control plane locally). Start in the repository root:

~~~sh
pnpm install --frozen-lockfile
node scripts/setup.mjs
pnpm build
pnpm dev
~~~

Open [http://127.0.0.1:4310](http://127.0.0.1:4310), switch language via **外观 · 中文 / EN → English**, select **User 1**, and click **Sign in**. Send a message to verify the development echo, try **Apps → New checklist** without any API key, or sign in as **User 2** in a second browser profile to test invitations and group chat. [Development accounts](docs/connection-and-auth.md#开发阶段用邮箱和密码)

`node scripts/setup.mjs` creates `.env` on first run and preserves existing settings. Local `pnpm dev` runs the web app, API, and SSE in one process backed by `.data/app.sqlite`. To run the Rust/Axum control plane locally, build `crates/control-plane` (`cargo build --locked`) and launch `value-brand-control --instance` (or set `VALUE_BRAND_SPACE_WRITER=rust`). For legacy WebSocket testing, initialize with `node scripts/setup.mjs --centrifugo` and start `docker compose up -d realtime`.

### Connect a model

Stop the dev server before switching `.env` model settings, or configure channels live in Admin UI:

- **Multi-channel direct (recommended):** Open **Admin → Model accounts** to add one or more OpenAI-compatible or Anthropic endpoints with independent keys, pricing, and membership allowances (Free / VIP / VIP Pro). ([ADR 0022](docs/adr/0022-model-channels-and-settlement.md))
- **Quick `.env` direct:** Set `MODEL_PROVIDER` (`openai` or `anthropic`), `MODEL_ID`, `MODEL_BASE_URL`, and `MODEL_API_KEY`, then run `pnpm dev`.
- **Existing Pi setup:** Run `pnpm dev:pi` to reuse the default custom provider from your local Pi config.
- **Optional New API gateway:** Connect a pinned New API instance for weighted quota pools, then sync channels in **Admin → Model accounts**. [Gateway setup](docs/self-hosting.md#在-fioly-中配置-new-api) · [Model access & usage](packages/model-gateway/README.md)

---

## Choose where to run a task

In a private chat, open **Run on** to choose **this device**, another online device, or the **server** (for server-eligible steps).

- **Device-executed tools:** Web search (Bing/DuckDuckGo), public HTTPS page reads, price watches, read-only HTTP MCP servers (tokens live in memory only), local files, calendar, and health summaries execute on the chosen authorized device. To check your phone's calendar from your laptop, enable **Profile → Device and privacy → Accept tasks from my other devices** on your phone and preview/approve the exact fields before sharing.
- **Server orchestration:** The server handles model calls, metering, scheduled reminders/plans, group business transactions, and durable multi-device delivery. If a required device is offline when a device tool step runs, the task enters **Waiting for device** instead of moving private tools to the cloud.
- **Community guard devices:** Administrators pair a dedicated always-on computer for public assistant tools (e.g., ticket lookups) using scoped, revocable credentials isolated from personal sessions. [Device pairing](docs/self-hosting.md#社群查票设备) · [Search and MCP](packages/files/README.md#设备上的搜索与-mcp)

---

## Make the assistant yours

- **Companion, skills & memory:** Rename Fio, pick a companion ([Bloub](https://github.com/meowsora/bloub) loads on demand with reduced-motion support), and author reusable skills like **Morning brief** or **Weekend plans**.
- **Advanced controls:** Admins have direct access; members unlock by tapping the version seven times in **Profile**. Select allowed models, reasoning effort, tool connections, and thinking/tool-call visibility.
- **Context inspector:** Click the usage meter or send `/context` alone to inspect per-round input, output, tool results, and estimates vs. provider usage, or pause memory / set a fresh conversation boundary.
- **Model accounts & plans:** Configure model access and daily/monthly token or USD budgets for members, public assistants, and operations, with pending-settlement reconciliation. [Gateway billing](packages/new-api/README.md)

### Dictation and voice conversations

On mobile, hold the empty composer to speak — release to send, slide up to cancel, or slide right to edit as a draft. On desktop, hold the microphone button or **Alt + S**. Tap the waveform icon in an empty composer for a live voice call.

Fioly reads new private replies aloud by default (toggle with the header speaker icon). Choose **Katy**, **Rick**, or upload/record a private custom voice (up to 8 MiB) under **Profile → Voice and playback**.

<details>
<summary>Set up local speech recognition (TinyASR) and synthesis (NeuTTS Mini 1)</summary>

Use HTTPS or loopback and allow microphone access. To bundle **TinyASR** into Web/Desktop/Mobile builds, stage the WebAssembly runtime and language assets, then set `VALUE_BRAND_SPEECH_RUNTIME` to your Speech Runtime checkout before `pnpm build`, `pnpm web`, or `pnpm native:android`. [Speech Runtime Web SDK](https://github.com/CaiZongyuan/speech-runtime/blob/7e5a5a0a9c91573349088c24c956029508fe37d6/docs/WEB.md#opt-in-tinyasr-recognition)

Android releases bundle on-device **Q8 NeuTTS Mini 1** synthesis (`VALUE_BRAND_ANDROID_SPEECH`). To serve NeuTTS to Web/Desktop clients from your server, place `katy.wav`, `rick.wav`, and `transcript.txt` in your instance `voices/` directory (or set `VALUE_BRAND_VOICE_DIR`), run `python scripts/serve-neutts.py /path/to/neutts-mini-1/app.py`, and set `VALUE_BRAND_NEUTTS=1` before starting Fioly. [Speech assets and licenses](docs/release.md#推出版本)

</details>

---

## Deploy and customize

On Linux amd64 with Docker and HTTPS, run from the repository root:

~~~sh
bash deploy/vivian.sh install        # latest stable (built-in SSE when supported)
bash deploy/vivian.sh install v0.7.0 # specific release (auto-enables Centrifugo for v0.7.0)
bash deploy/vivian.sh update         # upgrade preserving existing transport & rollback safety
~~~

Enter your HTTPS origin (domain or direct IP via `TRUSTED_ORIGINS`) and the first administrator's credentials. `deploy/vivian.sh` probes image capabilities, validates config before touching the running container, and rolls back automatically on failed boot. [Self-hosting and recovery](docs/self-hosting.md) · [Server images](https://github.com/CaiZongyuan/value-brand/pkgs/container/value-brand)

**Build your own branded product:** Click [Use this template](https://github.com/CaiZongyuan/value-brand/generate). Use `MODULES=community` for Fioly's full community suite, or `MODULES=empty` with a clean `DATA_DIR` for the base assistant + messaging + light-apps core. Edit the blank product manifest and set `VALUE_BRAND_PRODUCT=blank` across Web, Desktop, Android, and iOS builds. [Product identity and signing](docs/release.md#选择构建产品) · [Module boundaries](docs/ARCHITECHTURE.md#a2-模块分工)

---

## Run a client

Installed clients default to the [configured server](products/vivian.json) and let you switch servers on the sign-in screen.

| Platform | Local build & run |
| --- | --- |
| **Web** | `pnpm build` builds static assets served by the instance. Run `pnpm web` in a second terminal for Vite hot reload. |
| **Electron Desktop** | `pnpm desktop` runs in dev mode. `pnpm build && pnpm package:desktop` creates a Windows/Linux portable bundle (`apps/desktop/out/Vivian/Fioly.exe`; pass `--local-server` for loopback testing). |
| **Android (Native Compose Preview)** | Set `JAVA_HOME` (JDK 21 / Android Studio JBR) and `ANDROID_HOME` (API 37). Run `pnpm native:android` to build `.artifacts/native/android/Fioly-Native-Preview.apk` (Jetpack Compose garden, chat, checklists, voice & native SQLite). |
| **Android (Standard Capacitor)** | Run `pnpm build && pnpm android` for the standard WebView APK (`com.valuebrand.app`), or `node apps/mobile/build.mjs release` for an unsigned release APK. |
| **iOS (Capacitor / SwiftUI Preview)** | Run `pnpm ios` or `pnpm native:ios` and open [`apps/mobile/ios/Vivian.xcodeproj`](apps/mobile/ios/Vivian.xcodeproj) in Xcode on macOS. [iOS guide](apps/mobile/ios/README.md) |

<details>
<summary>Connect an Android phone over USB for local server debugging</summary>

Replace `SERIAL` with the device ID from `adb devices`. Enter `http://127.0.0.1:4310` on the debug sign-in screen and re-run `adb reverse` after reconnecting USB.

~~~sh
adb -s SERIAL install -r .artifacts/native/android/Fioly-Native-Preview.apk
adb -s SERIAL reverse tcp:4310 tcp:4310
~~~

</details>

### Use the CLI

~~~sh
pnpm fioly status
pnpm fioly devices --demo user1
pnpm fioly groups --demo user1
pnpm fioly tools --demo user1
pnpm fioly ask "How many groups have I joined?" --demo user1
pnpm fioly search "Node.js documentation" --demo user1
~~~

For a remote instance, set `VIVIAN_SERVER` and `VIVIAN_TOKEN`. [CLI skill](.agents/skills/vivian/SKILL.md)

---

## Verify changes

~~~sh
# TypeScript, Web bundle, and Vitest suite
pnpm typecheck
pnpm build
pnpm test

# Rust control plane (fmt, clippy, unit & integration tests)
cargo fmt --all --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked

# Hono CLI & Rust/Hono cross-process parity checks
pnpm exec hono --help
pnpm exec hono request /api/health --trace
pnpm smoke
node scripts/check-api.mjs
pnpm exec tsx tests/compat/instance.ts
~~~

Set `CENTRIFUGO_TEST_DOCKER=1` to include legacy Centrifugo container tests. [Full CI workflow](.github/workflows/ci.yml) · [Hono CLI](https://hono.dev/docs/agents/cli)

---

## Project guide

- **Engineering & Audit Evidence:** [Audit-4 Summary](docs/audit-4.md) · [Runtime Topology](docs/audit-4/architecture.md) · [Benchmark Report](docs/audit-4/performance.md) · [Delivery & Device Evidence](docs/audit-4/delivery.md) · [SQLite Decision (ADR 0025)](docs/adr/0025-optional-postgresql.md)
- **Specs & Planning:** [Product Scope (P8/P9)](docs/PRODUCT.md#p8-模板与版本范围) · [Technical Architecture](docs/ARCHITECHTURE.md) · [All ADRs](docs/adr/) · [Glossary](GLOSSARY.md) · [Milestones](docs/development-plan.md)
- **Platform & Ops:** [Self-Hosting & Recovery](docs/self-hosting.md) · [Release Process](docs/release.md) · [Native Mobile Plan](docs/native-mobile-plan.md) · [Client Validation](docs/client-feasibility.md) · [Group Chat Regressions](docs/group-chat.md) · [Performance Log](docs/performance.md)
- **Agent Workflows:** [AGENTS.md](AGENTS.md) · [Skills](.agents/skills/) · [Claude Skills](.claude/skills/) · [Skill Lock](skills-lock.json)

Built with [UI SDK](https://ui-sdk.dev) and [Kubai Line icons](https://icons.kubai.design/). Photos from Unsplash · [Lake](https://images.unsplash.com/photo-1470770841072-f978cf4d019e) · [Gallery](https://images.unsplash.com/photo-1518998053901-5348d3961a04) · [License](https://unsplash.com/license).
