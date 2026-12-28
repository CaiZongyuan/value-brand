# Vivian performance measurements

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
