# Vivian performance measurements

## Per-request content

At `4815d3c` on Windows x64, the production build loads 208,697 gzip bytes of initial scripts and CSS. The 42 chunks total 633,688 gzip bytes. Chat requests only the optional thinking text when enabled. Opening the inspector fetches the selected reply’s request and response bodies. The server keeps live text in memory and writes completed text once per model request.

An Android emulator running Pi on the device completed a two-request clock query with GLM-5.3-Flash at low effort. The chat and inspector displayed identical text. The APK started in 787 ms on the PHK110 and 1,538 ms on the emulator in one cold start each, measured with `am start -W`.

## Conversation activity and context

Measured on 2026-12-29 at `c5bd3a2` with Node 24.18 on Windows x64. The production build contains 208,697 gzip bytes of initial scripts and CSS and 629,838 gzip bytes across 42 chunks. The activity timeline and context inspector load on demand. The desktop worker is 113.86 kB gzip.

With `pnpm bench --samples 12 --desktop` and the mock provider, median conversation list latency was 1.82 ms. Median first visible text was 108.65 ms and median completion was 114.38 ms. One Electron launch reached the email field in 413 ms. Android reported 894 ms for one cold launch on a PHK110 and 1,421 ms on the Android 36 emulator using `am start -W`. These launch times measure the activity opening.

In a separate Android emulator session with GLM-5.3-Flash at low effort, Pi on the device checked group membership and local time in two model requests. The first text arrived at 3.33 s and the reply completed at 3.79 s. The second request recorded 273 ms of reasoning activity. Setting a new history boundary yielded zero prior messages on the next turn. Restoring history included four prior messages. This single run checks the counters and execution path.

## M3 device execution

Measured on 2026-12-29, Windows x64 and an Android 36 x86_64 emulator. The M3 production web build at `5bb5705` loads 208,187 gzip bytes of initial scripts and CSS. All JS and CSS chunks total 604,955 gzip bytes. The device Worker loads on demand and adds 108.93 kB gzip when used. The Electron worker bundle is 113.86 kB gzip. A local launch of the Android USB build with an existing session took 954 ms according to `am start -W`.

An isolated WebView probe ran a two-turn Pi loop with a controlled provider, one call to the device clock and an IndexedDB cleanup. The first run took 726 ms and the second 245 ms. Both finished with zero temporary Pi databases. Two samples establish that the path runs. They provide limited latency coverage.

| Real GLM run | First visible text | Completed | Model turns |
| --- | ---: | ---: | ---: |
| Android clock and group count | 3.03 s | 3.71 s | 2 |
| Selected local note | 4.16 s | 4.51 s | 2 |
| Phone to Windows folder and file | 5.08 s | 5.24 s | 3 |
| Server took over web search | 2.87 s | 3.00 s | 2 |

These are individual end-to-end runs with automated approval of synthetic data. The figures include model and device round trips. For the Windows case the test selected a temporary folder and read a real text file.

~~~sh
pnpm bench:android --serial emulator-5554 --seconds 8
~~~

The sampler uses ADB process statistics and `dumpsys meminfo`. With the app visible and registered, one eight-second idle window used 3.61% of a CPU core and ended at 111.67 MiB PSS. A separate eight-second window containing a device time query used 20.17% of one core and ended at 112.26 MiB PSS. These figures describe the Android host process. Isolated WebView rendering processes and the model server have separate footprints. Short samples from an emulator cannot predict phone battery life. The script reports whole-device charge change only on unplugged hardware that exposes a charge counter. Use a physical device with wireless ADB for that measurement.

## M2 baseline

Measured on Windows x64 with Node 24.18 on 2026-12-29. The integrated client and server are at `4a2b8d2`. The login comparison uses the UI release at `06ebaa1`. Run from the repository root after `pnpm build`.

~~~sh
pnpm bench --samples 12 --desktop
pnpm bench --samples 10 --pi
node packages/files/test/live.ts
~~~

## Client

| Metric | Measurement |
| --- | ---: |
| Initial JS and CSS, gzip, UI release | 378,248 B |
| Initial JS and CSS, gzip, integrated | 208,159 B |
| All integrated JS and CSS chunks, gzip | 477,290 B |
| Electron launch to visible email input | 380 ms |
| Electron renderer first contentful paint | 624 ms |
| Android debug APK with USB preset | 9,295,968 B |

The initial bundle sums scripts, module preloads and styles linked by `index.html`. Each file is compressed separately for comparison. Images and on-demand chunks are outside that sum. The installed app loads the workspace on sign-in. Reports, health, collaboration and the companion renderer have separate loading boundaries. Message-only notifications skip the profile, invitation and account reads. Electron uses one fresh profile per benchmark run. The email control check observes DOM visibility, and FCP uses the Chromium paint timeline. These are separate clocks and single samples.

### Vivian garden presets

Windows, i7-12700H (20 logical processors), Electron 45.7.0 at 1202 × 773 CSS pixels and scale 1. The desktop client used a temporary profile and a local development account with periodic sync. The window was hidden with background throttling disabled. The renderer reported a visible document and advancing video time. These measurements cover the Electron client. GPU utilization and battery consumption were not measured.

Each build used two 7-second samples per state, with 3.3 seconds to settle after each change. Both used the morning scene. CPU is the sum of Electron process CPU time deltas divided by elapsed time and logical processor count. Private memory sums the Windows private bytes reported by those processes once per second and averages the samples.

| State | CPU before | CPU at `1923756` | Private MiB before | Private MiB at `1923756` |
| --- | ---: | ---: | ---: | ---: |
| Garden playing | 3.92% | 0.68% | 555 | 553 |
| Reduced motion | 0.06% | 0.04% | 553 | 608 |
| Chat idle | 0.09% | 0.07% | 512 | 561 |

The client retained the 30 fps video, removed continuous transforms on the light and flower layers, bounded the avatar entrance and replaced live backdrop blur on the home controls with translucent fills. No dropped frames were added during the four measured playback windows. Private memory varied across scene changes, with readings from 506 to 680 MiB on the new build. Separate fresh launches with one 12-second sample each averaged 500 MiB for the animated night scene, 330 MiB for reduced motion from startup, and 280 MiB for the classic welcome screen.

### Interactive garden

The interactive garden in `74a31ab` shares two transparent 1024 × 1536 WebP flower layers and a defocused meadow across all four light settings. The default Bonbon uses poses rendered from the existing Bloub player for the home and chat header. Other pets and the profile preview still use the live player. After 20 seconds without input, the garden pauses at the current pose and stops the light cycle timer.

The comparison used the same desktop setup and metric definitions as above. Two fresh profiles per version followed the sequence below with the default pet. Each stage settled for 1.9 seconds before sampling. The idle sample followed a further 12 seconds without input after the first sample. The wake step sent a focus event and pointer movement. The chat sample followed a local development echo. The final focus-ring and light transition polish followed the timing runs.

| Stage | Sample | Video garden MiB | Interactive garden MiB | Video garden CPU | Interactive garden CPU |
| --- | ---: | ---: | ---: | ---: | ---: |
| Morning | 8 s | 596 | 322 | 0.58% | 0.56% |
| Idle | 8 s | 489 | 244 | 0.57% | 0.04% |
| Wake | 6 s | 477 | 236 | 0.58% | 0.47% |
| Chat | 7 s | 559 | 404 | 0.57% | 0.12% |

The interactive garden reported three running animations while active, zero while idle and three after waking. No video or canvas was mounted in the default home or chat header. Chat CPU varied considerably across the two video-garden runs (0.04% to 1.10%). Battery life and GPU utilization were unmeasured.

## Server and real provider

The benchmark creates a fresh SQLite database, an isolated demo identity and a personal chat. It performs sequential in-process Hono requests with a growing history. The contacts tool is timed separately before the model. The provider receives a short prompt asking for `OK`. The Pi run uses the configured provider and incurs its normal usage charges. First visible text measures the first non-empty assistant update from the runtime. Completion includes model work and harness cleanup. Both exclude client polling and rendering.

| GLM-5.3-Flash, low effort, 10 samples | Median | P95 |
| --- | ---: | ---: |
| Read conversations | 1.40 ms | 2.13 ms |
| List contacts | 0.36 ms | 0.76 ms |
| First visible text | 754 ms | 1,192 ms |
| Completed run | 759 ms | 1,201 ms |

Process RSS was 149.24 MiB after creating the application and 209.50 MiB after the ten calls. Application import and initialization took 976 ms. The mock run with 12 samples measured 119 ms median to first visible text and 149 ms P95. Each P95 uses nearest rank, so the slowest run determines it in these small samples. Real latency varies with provider load, prompt length, tool rounds and network conditions.

## Tool checks

| Public query | First call | Second call |
| --- | ---: | ---: |
| Bing search, five Node.js results | 404 ms | 412 ms |
| Microsoft Learn page, 12,000 characters | 1,641 ms | 1,502 ms |
| List read-only MCP tools | 2,482 ms | 2,148 ms |
| Query Azure App Service via MCP | 3,768 ms | 3,205 ms |

These are direct tool timings. An independent end-to-end GLM run with a fresh database and two joined groups produced a count of two via `list_my_groups`. The first text arrived at 2.31 s. Searching for Node.js documentation produced a sourced answer at 2.06 s. A Microsoft Learn query produced its first text at 6.29 s. The server rejected a zero-budget request before generation. The test also verified that another account received HTTP 404 for the run details.

The scripts exercise one account at a time. The [New API probe](../packages/new-api/README.md) covers low-balance concurrency, ledger recovery and simulated upstream charges. Mobile battery use, iOS performance and production multi-user throughput require separate measurements.

## Client sync and message cache

Measured on 2026-12-30 with Node 24.18 on Windows x64 against baseline `54ffb2a`. A simulated SDK connection delivered connected and subscribed together. Over the first 60 seconds of foreground idle time, including startup, the client made 2 sync requests, down from 15. These counts cover only `/api/sync`. A healthy connection checks for missed events after 30 seconds of quiet. Without live delivery, a working HTTP connection checks every 4 seconds. Native clients retain background publications for unread notifications. Web tabs disconnect while hidden. [Sync tests](../packages/client-runtime/sync.test.ts) · [Apple background lifecycle](https://developer.apple.com/documentation/uikit/preparing-your-ui-to-run-in-the-background) · [Android network access](https://developer.android.com/develop/connectivity/network-ops/network-access-optimization)

In the in-memory Hono messaging fixture, 100 prior messages of 160 ASCII characters each preceded two questions and their replies. After the first reply streamed `answer`, a full read returned 104 rows and 41,556 UTF-8 JSON bytes. The overlapping tail returned 4 rows and 1,264 bytes. The merged rows matched a fresh full read. These are raw response sizes before transport compression. [Message tests](../packages/client-runtime/messages.test.ts) · [Matrix incremental sync](https://spec.matrix.org/latest/client-server-api/#get_matrixclientv3sync) · [AI SDK stream throttling](https://ai-sdk.dev/docs/ai-sdk-ui/chatbot)

Each login keeps up to five recent histories in memory, with a limit of 1,000 rows and 262,144 text characters per cached room. Reopening requires an authorized overlap. A missing or changed anchor triggers a fresh snapshot. The server currently revises only streaming rows. Editing older finalized messages would require invalidating the prefix. Conversation, read, device and poll changes can share a cursor page while updating distinct views. [Android data synchronization](https://developer.android.com/topic/architecture/data-layer/offline-first#synchronization)

Versioned static assets use the existing immutable HTTP cache. Identity, access tokens and service configuration stay online. Simultaneous preview and download of the same attachment used one GET and one independently authorized HEAD in the IndexedDB fixture. Cached files use the server ETag and size when available. [Attachment tests](../apps/web/AttachmentCache.test.tsx) · [Apple URLCache](https://developer.apple.com/documentation/foundation/urlcache)

### Realtime and client integration after 0.6.2

On 2026-12-31, the integrated source at `787055e` passed the production Web build, TypeScript, 764 Vitest cases with Centrifugo enabled and 138 Hono CLI steps. The optional RustFS case was skipped. The run used an isolated copy of the released source plus the 36 changed files, checked against the integrated commit.

The authenticated sync fixture sent 593 notifications for one account, including a removal and repeated conversation changes for the same key. The compact response returned both invalidations in one request at cursor 593. Tests also cover more than 2,000 repeated events, over 100 distinct keys and account isolation. The unread-room fixture fetched the profile, invitations, user and message list once each. [Sync API](../packages/auth/auth.test.ts) · [Workspace requests](../apps/web/Chat.test.tsx)

The integration covers layered garden selection, daily previews, playback-driven pet animation, account usage percentages and synchronized context views. Hardware audio timing, GPU load, battery use and iOS interaction still need device measurements. [Garden](../apps/web/Garden.test.tsx) · [Playback](../apps/web/pcmPlayback.test.ts) · [Context](../packages/agent-ui/context/context.test.tsx)

## Android streaming speech

An Android 16 x86-64 emulator ran the ARM64 builds with a separate app ID and the Internet permission removed. Both runs used the same Chinese recording as the Web Audio microphone source, the shipped TinyASR worker, Katy and a scripted reply. The first clause arrived after 250 ms and the complete sentence after 1,450 ms. First playback is the player's start signal. Hardware output latency, provider response time and a human listener's assessment require separate measurements.

| Interval in milliseconds | v0.5.0-beta.1 | Streaming build |
| --- | ---: | ---: |
| First use after install to playback | 4,292 | 3,065 |
| Repeating the same sentence to playback | 2,153 | 821 |
| Recording end to submitted text | 2,797 | 2,089 |
| Submission to first reply clause | 254 | 251 |
| First reply clause to playback | 3,533 | 1,347 |
| Recording end to reply playback | 6,584 | 3,687 |

These single-run timings include the initial short PCM buffer. They exercise the actual capture, turn controller and player. Re-run controller regressions with [speech tests](../apps/web/deviceSpeech.test.tsx) and [call tests](../apps/web/Chat.test.tsx).
