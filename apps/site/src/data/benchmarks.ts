export interface BenchmarkMetric {
  readonly id: string
  readonly value: string
  readonly unit?: string
  readonly labelEn: string
  readonly labelZh: string
  readonly conditionEn: string
  readonly conditionZh: string
  readonly provenance: string
  readonly evidenceUrl: string
  readonly scope: 'headline' | 'detailed'
}

export const BENCHMARK_METRICS: readonly BenchmarkMetric[] = [
  {
    id: 'idle-rss',
    value: '13.45',
    unit: 'MiB',
    labelEn: 'Idle control-plane RSS',
    labelZh: '控制面空闲常驻内存 (RSS)',
    conditionEn:
      'Observed via fioly status on a single 4C4G Ubuntu 24.04 host (server-v0.9.1, local storage, behind Caddy). Excludes Caddy RSS and transient Node 24 memory during active LLM turns; not a sustained-load guarantee.',
    conditionZh:
      '在 4C4G Ubuntu 24.04 单机（server-v0.9.1、本地存储、Caddy 反代）通过 fioly status 观测得到；不含 Caddy 与活跃对话期瞬时拉起的 Node 24 内存，不代表满载承诺。',
    provenance: 'server-v0.9.1 · README.md',
    evidenceUrl: 'https://github.com/CaiZongyuan/value-brand/blob/main/README.md',
    scope: 'headline',
  },
  {
    id: 'control-binary',
    value: '~17',
    unit: 'MB',
    labelEn: 'Standalone Rust/Axum binary',
    labelZh: '独立 Rust/Axum 控制面二进制',
    conditionEn:
      'Static x86_64-unknown-linux-musl release build (strip + thin LTO). Complete server-v0.9.1 tarball including Web SPA, pi-worker.min.mjs (1.13 MiB), and fioly.sh is 26.31 MiB.',
    conditionZh:
      'x86_64-unknown-linux-musl 静态发布版（strip + thin LTO）；包含 Web SPA、pi-worker.min.mjs（1.13 MiB）与 fioly.sh 的 server-v0.9.1 完整包为 26.31 MiB。',
    provenance: 'server-v0.9.1 · release artifact',
    evidenceUrl: 'https://github.com/CaiZongyuan/value-brand/releases/tag/server-v0.9.1',
    scope: 'headline',
  },
  {
    id: 'idle-node',
    value: '0',
    unit: 'Node',
    labelEn: 'Always-on Node.js processes',
    labelZh: '常驻空闲 Node.js 进程',
    conditionEn:
      'Verified by pnpm run audit:no-hono (0 Hono code/deps). pi-worker.min.mjs spawns on demand via framed stdio JSON-RPC only during agent turns and exits after 60s idle.',
    conditionZh:
      '经 pnpm run audit:no-hono 验证（零 Hono 代码与依赖）；pi-worker.min.mjs 仅在 Agent 回合时按需拉起，空闲 60 秒自动回收。',
    provenance: 'server-v0.9.1 · audit:no-hono',
    evidenceUrl: 'https://github.com/CaiZongyuan/value-brand/blob/main/scripts/audit-no-hono.mjs',
    scope: 'headline',
  },
  {
    id: 'api-contracts',
    value: '375 / 375',
    labelEn: 'Axum HTTP contract steps',
    labelZh: 'Axum HTTP 契约回归步骤',
    conditionEn:
      '14 automated .jsonl contract suites executed against standalone value-brand-control --instance via pnpm run check:api.',
    conditionZh:
      '14 套 .jsonl 契约用例直连独立 value-brand-control --instance 实例通过 pnpm run check:api 全量验证。',
    provenance: 'server-v0.9.1 · check:api',
    evidenceUrl: 'https://github.com/CaiZongyuan/value-brand/blob/main/scripts/check-api.mjs',
    scope: 'detailed',
  },
  {
    id: 'audit-4-throughput',
    value: '2.77 ms',
    labelEn: 'Historical Audit-4 read P95 (pre-cutover)',
    labelZh: 'Audit-4 历史只读 P95（切换纯 Axum 前）',
    conditionEn:
      'Measured on commit 66f38a0 (hybrid Axum+Node baseline, 4 vCPU / 4 GiB, Caddy 2 HTTPS, 87 volumes, 587,490 requests; 1,938.3 RPS @ 16 conc). Retained with full raw CSV for transparency.',
    conditionZh:
      '测于提交 66f38a0（纯 Axum 切换前混部基线，4 vCPU / 4 GiB，Caddy 2 HTTPS，87 次独立卷、587,490 请求，16 并发 1,938.3 RPS）；保留完整原始 CSV 供复核。',
    provenance: '66f38a0 · docs/audit-4/measurements.csv',
    evidenceUrl: 'https://github.com/CaiZongyuan/value-brand/blob/main/docs/audit-4/measurements.csv',
    scope: 'detailed',
  },
  {
    id: 'garden-idle-cpu',
    value: '0.04%',
    labelEn: 'Desktop garden idle CPU',
    labelZh: '桌面端花园静置 CPU',
    conditionEn:
      'Measured on Electron 45.7.0 (Windows i7-12700H, commit 74a31ab) over an 8s window after the 20s idle pause stops ambient loops.',
    conditionZh:
      '测于 Electron 45.7.0（Windows i7-12700H，提交 74a31ab），在 20 秒静置暂停动效后采样 8 秒。',
    provenance: '74a31ab · docs/performance.md',
    evidenceUrl: 'https://github.com/CaiZongyuan/value-brand/blob/main/docs/performance.md',
    scope: 'detailed',
  },
] as const
