# 家庭清单服务器预算复测

[验收条件](../../docs/ARCHITECHTURE.md#服务器资源预算) · [上次实验](../../docs/agent-platform-plan.md#家庭清单资源测量) · [审计第 5 节](https://github.com/CaiZongyuan/value-brand/issues/4)

## 审计前基线

2027-01-01（UTC+8），工作树基线 `a7c571533745c150b1377a1ba3a3bd87e4ffc4f1`。实测本地镜像 `fioly:platform-bb8a40f`，ID `sha256:8c5368f6f4e5ea48ea6d2575ebca755ac5f072890f0cf784dcf42ed58c24e06a`。镜像对应的 `bb8a40f` 与交接版 `2aa7c72` 之间仅六个 Markdown 文件有差异。

Windows x64、Node 24.18.0、Docker Desktop 4.91.0 / Engine 29.8.0、Linux amd64、i7-12700H。所有容器按分配固定在逻辑 CPU 15。镜像内 Node 24.24.0，Node 自带 SQLite 3.54.1，Rust 使用打包的 SQLite。计时沿用各入口的持久化设置，未切换同步策略。数据卷位于 Docker Desktop，底层物理盘类型未核实。

下表为三轮独立重建的中位数及最小至最大值。空闲差值先在每轮配对相减。原始文件收录每个采样点、逐请求测量和状态核对结果。[脱敏 JSON](baseline/)

| 指标 | 社群模板 | 空白模板 |
| --- | ---: | ---: |
| 空闲 RSS 增量，MiB | 2.076（−3.434 至 2.361） | 0.095（−1.465 至 2.030） |
| 空闲单核 CPU 增量，百分点 | 0.000（−0.007 至 0.013） | 0.037（−0.040 至 0.040） |
| 空闲文件增量，MiB | 3.730（3.727 至 3.730） | 3.730（3.727 至 3.730） |
| Rust 入口完整 HTTP P50 / P95 / P99，ms | 2.824 / 5.023 / 8.231 | 3.672 / 10.046 / 19.320 |
| Rust 入口完整 HTTP P95 范围，ms | 4.730 至 5.495 | 6.294 至 10.655 |
| Rust 进程 CPU，ms/次 | 0.780（0.590 至 0.810） | 1.030（0.960 至 1.230） |
| Rust 入口 WAL 峰值，MiB | 3.984 | 3.976（3.968 至 3.984） |
| Rust 入口合计文件峰值增量，MiB | 0.833（0.821 至 0.876） | 0.837（0.833 至 0.848） |
| Hono 进程内请求 P95，ms | 7.332（5.723 至 8.791） | 37.358（24.183 至 42.145） |
| Hono 事务平均进程 CPU，ms/次 | 0.598（0.461 至 0.722） | 1.340（1.125 至 1.604） |
| Hono 事务 P95，ms | 3.308（2.842 至 3.552） | 27.617（14.467 至 28.251） |

六轮空闲对照均在 8 MiB、单核 0.5 个百分点和 8 MiB 的预算内。六轮 Rust 写入的文件增量均在 16 MiB 内。改以预热前为起点，文件合计峰值增量最高 4.007 MiB。默认 Rust 入口的事务 CPU 和事务 P95 缺少直接测量。

Hono 兼容写入在空白模板的前三轮均超出平均进程 CPU 1 ms、耗时 P95 5 ms 的预算。第一轮最慢 50 笔的事务墙钟时间平均 118.68 ms，同期进程 CPU 平均 2.11 ms。样本无法区分 SQLite 锁等待、磁盘同步和调度延迟。两个模板先后分时段测量，另做两轮顺序交叉复测以检验波动。

| 交叉复测顺序 | Hono 事务平均进程 CPU，ms/次 | Hono 事务 P95，ms | Rust 完整 HTTP P95，ms |
| --- | ---: | ---: | ---: |
| [A](cross-a/) 社群 → 空白 | 0.904 → 0.782 | 7.822 → 6.493 | 4.042 → 5.727 |
| [B](cross-b/) 空白 → 社群 | 0.666 → 0.559 | 3.752 → 3.767 | 7.100 → 7.450 |

交叉复测中，两个模板的 Hono 事务 P95 在 A 轮均超标，B 轮均达标。按 10 轮合计，事务 P95 超预算 5 轮，平均进程 CPU 超预算 3 轮，无法把超标稳定归因于模板。

含交叉复测的 20 轮共 20,000 次计时勾选，错误、超时、未发出请求均为零。每轮重放后仍为 1,081 版，全部 20 项已清空勾选，保留 64 条编辑回执。三名成员各自的变更序号都是 1,080，各保留 64 条变更。其他清单版本、未来计划及模板数量核对通过。消息、模型调用均为零，Rust 入口待发队列在重放后 1 秒复查时为空。WAL 最高 4.020 MiB，合计文件峰值增量最高 0.911 MiB，按预热前起算最高 4.043 MiB。

## 复跑

在仓库根目录用 Node 24 和 Docker Linux 容器运行。把镜像换成本地候选镜像，选择可用逻辑 CPU 和全新结果目录名。每组默认独立建库三轮。每个模板的空闲测量约需 17 分钟。多轮共用一个 CPU 时顺序执行。

~~~powershell
pnpm exec hono --help
$flow = pnpm exec hono batch tests/space-items.jsonl apps/server/index.ts --compact | ConvertFrom-Json
if (!$flow.ok -or $flow.data.summary.failed -or !$flow.data.summary.passed) { throw 'space-items' }
$budgetImage = 'fioly:platform-bb8a40f'
foreach ($productId in 'vivian','blank') {
  foreach ($scenario in 'idle','write','hono') {
    node tests/list-budget/run.mjs $budgetImage 15 rerun $scenario 3 $productId
    if ($LASTEXITCODE) { throw $scenario }
  }
}
$failedBudgets = @()
foreach ($productId in 'vivian','blank') {
  node tests/list-budget/report.mjs rerun $productId
  if ($LASTEXITCODE) { $failedBudgets += $productId }
}
if ($failedBudgets.Count) { throw ($failedBudgets -join ', ') }
~~~

交叉复测依次对 `hono` 和 `write` 执行 `node tests/list-budget/run.mjs $budgetImage 15 LABEL MODE 1 PRODUCT`。每个模式先选一个新目录按社群、空白顺序各跑一轮，再选另一个新目录按空白、社群顺序各跑一轮。

原始 JSON 位于本目录下的结果目录。脚本按镜像 ID 固定本轮版本，拒绝覆盖同名结果。报告按文件打印分轮值和最小值、中位数、最大值。只读已保存的结果可用 `node tests/list-budget/report.mjs baseline vivian`。判定使用未舍入数据，正确性检查失败或可直接测得的指标超预算时返回非零。本批次 `baseline blank` 和 `cross-a` 的两种模板均触发 Hono 事务预算失败。`null` 表示没有该计时。`smoke 1` 仅用于验证新镜像可采样。

## 数据与边界

- 使用隔离的匿名 `/data` 卷、`--network=none`、每容器 4 GiB、开发账号、模拟模型和内置 SSE。启动种子进程创建真实表后退出。由脚本创建的容器与卷在每轮结束、出错或收到终止信号时用容器 ID 清理。`VALUE_BRAND_PRODUCT` 选择服务端模块。流量在容器回环地址上，驱动程序与服务共享所分配的 CPU。
- 两组各有相同的三个开发账号，空闲期间零客户端连接。直接预置 1,000 份清单，各 20 项、所有者和编辑者及只读者各一人、次日唤醒的 `light_watches` 记录、一项的 `light_app_shares` 模板。所有者轮换，编号固定，唤醒与过期时间相对建库时间。预置跳过单账号分享数和计划数限制，计划仅用于测量调度索引，没有绑定设备。
- `idle` 交替启动空库和千份清单，`--instance` 健康且后台工作器在线后预热 10 秒。每组记录起点和 60 个 5 秒间隔，按后 60 点平均进程 RSS。读取 `smaps_rollup` 的 RSS/PSS，按同一采样点合计 Rust、Node 和常驻 esbuild，单列 Rust 与 Node 的合计差。CPU 取各服务进程 `/proc/PID/stat` 的用户态与内核态 tick 差除以时长及 CLK_TCK。采样器和写入驱动进程分开记账。每轮增量取千份组减空库组，负值按实报告。RSS 可重复计算共享页，受堆回收时机影响。
- `write` 使用新建的千份清单卷，两个账号经真实登录取得 Bearer 会话。所有者和编辑者轮流向同一清单的 `POST /api/light-apps/spaces/:id/items` 串行提交，逐项勾选再清空。预热 80 次后计 1,000 次，逐次核对状态、授权代次和版本。完整请求从发起至读完响应正文，含 Rust 鉴权、写入和读取最新详情。计时单位为微秒，报告为毫秒，百分位按最近秩。`gapUs` 为上一响应结束至下一次发起的间隔，含状态校验和磁盘采样。字节数取正文。吞吐按实测循环总时间计入间隔。每轮 P99 仅约 10 个尾部样本。
- 标准镜像中的 Rust 写事务没有独立计时点。`rustCpuMs` 是 `--instance` 整个进程 CPU 增量除以 1,000，包含鉴权、读回和其他请求处理。`serviceCpuMs` 加计 Node 与 esbuild。两者的 tick 分辨率是每 1,000 次请求 10 ms。`hono` 另起独立库，关闭工作器，调用镜像自带的 Hono 兼容写入入口 `app.request`，记录该连接 `BEGIN IMMEDIATE` 调用前到 `COMMIT` 成功后的耗时与 `process.cpuUsage`。此组提供 Hono 写事务的直接测量。Rust 事务 CPU 和 P95 需在 [Rust 提交路径](../../crates/control-plane/src/spaces/http.rs) 内独立插桩才能直接判定。
- 记录主库、WAL、SHM、其余文件的字节数和分配块。`diskChanges` 从预热后开始，每笔结束采一次，仅保留变化点，索引 1,001 为重放后。`peakMiB` 是计时区间内同一时点文件合计峰值减预热后合计，`sinceColdMiB` 另以预热前为基准。采样可能遗漏单笔内部的瞬时增长。重放最后一笔后检查 1,081 版、64 条回执、每个账号的变更序号及保留量、其他清单、模型调用、消息和待发队列。Hono 关闭工作器时保留每账号一条合并待发记录。
