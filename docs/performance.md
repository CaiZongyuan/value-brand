# Vivian performance measurements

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
