# 2027-01-01 群助手重邀误撤终验

**通过。** 在 Windows x64 从 `66f38a01b5bb460bf082668e38597f30b8c2f691` 全新归档复核。空白和社群模板均阻止旧请求撤回重新加入的助手。工作树跟踪文件只读，归档原始文件 1,258 个经换行归一化后与提交一致。初验报告与脚本散列复核一致。

| 场景 | 实测结果 |
| --- | --- |
| 成员页旧请求 | 两模板各原样重放 19/19 步。助手重新加入后，只有参与者 ID 的旧请求、携带旧 `audienceVersion` 的成员及群主请求均返回 409，新邀请仍有效。当前版本撤回返回 200，重复提交返回 409。主人退群后，成员页无版本、旧版本和当前版本请求均返回 403。 |
| 邀请记录 | 群外主人通过当前邀请撤回返回 200，旧邀请和重复撤回返回 409。其他群的授权仍有效。管理员代撤 403，已撤销登录 401，群外主人读写群消息 403。两模板各通过版本校验 30/30、退群后校验 27/27、邀请流程 70/70。 |
| 真实成员页组件 | ui-sdk + jsdom 渲染 Directory，接入 Hono 群聊夹具。相同名单重邀后版本 3 → 5。刷新使旧确认框关闭，点击已失效按钮或取消均发出 0 次请求。刷新前提交版本 3 返回 409 并触发刷新，重新确认提交版本 5 返回 200，版本升至 6。成员页和邀请记录专项 6/6。 |
| 消息故障恢复 | 503 后补拉、断流重连、丢失回执、重试去重、退群重入、草稿恢复均通过。两模板各用两个主人会话并发撤回，同一邀请各得 200、409 一次。旧执行停止，迟到片段和结果发布 0 次。重入后新一轮历史为空，两会话补拉游标均为 5。 |
| Rust 群列表 | Hono 与 Axum 在同库切换及重启时的群列表深比较通过。两模板各用临时 `--instance` 对照两个账号的列表和 SQLite，群版本依次为 1、3、5、5、6、7、8、9。拒绝旧操作后仍为 5，非群会话无该字段。 |

**仓库验证命令。** 以下命令均退出 0。Vitest 两组共 393 项通过，失败和跳过均为 0。

- `pnpm install --frozen-lockfile --offline`、`pnpm exec hono --help`、`node scripts/check-api.mjs`、`pnpm typecheck`。Hono 14 批 375/375。
- `pnpm exec vitest run packages/messaging/tests packages/directory packages/personal/tests/authorization.test.ts packages/auth/auth.test.ts packages/auth/events.test.ts packages/files/test/expiry.test.ts packages/files/test/session.test.ts packages/agent/model-recovery.test.ts packages/model-gateway/meter.test.ts packages/devices/tests packages/light-apps/spaces.test.ts packages/light-apps/Spaces.test.tsx packages/client-runtime/messages.test.ts packages/client-runtime/sync.test.ts packages/client-runtime/receipt.test.ts packages/client-runtime/draft.test.ts --maxWorkers=2 --reporter=json --outputFile=target/focused.json`。核心 26 个文件 258/258。
- `pnpm exec vitest run apps/web/Chat.test.tsx apps/web/ChatNative.test.tsx --maxWorkers=1 --reporter=json --outputFile=target/chats.json`。聊天与原生消息 135/135，含初验间歇失败的两项。
- `cargo -Vv` 核实 huacnlee/cargo 0.103.0-6。`cargo build --locked -p value-brand-control -j 3`、`cargo test --locked -p value-brand-control -j 2 -- --test-threads=2`，Rust 37/37。
- `pnpm exec tsx tests/compat/message-http.ts`、`pnpm exec tsx tests/compat/instance.ts`、`pnpm exec tsx tests/compat/compare.ts`。跨进程读写及恢复通过，SQLite 争用时健康检查 2.8 ms，离线响应 59/59 一致，冻结库字节一致。

**独立复查脚本。** 辅助脚本仅在隔离副本。两模板分别将 `<模板>` 替换为 `blank`、`vivian`。`node target/qa-stale.mjs <模板>` 原样通过。初版 `qa-stale-left.mjs`、`qa-history.mjs`、`qa-room.test.tsx` 原样重放退出 1，分别因旧断言期望退群后返回 409、重邀后无版本请求能成功、刷新后旧框仍存在。实际依次为 403、409、旧框关闭。按终验条件复查的 `node target/qa-{version,outside,current}.mjs <模板>`、`pnpm exec tsx target/qa-{live,instance}.ts <模板>`（花括号内各脚本分别执行）和 `pnpm exec vitest run --config target/vitest.qa.config.ts target/qa-ui.test.tsx target/qa-member-final.test.tsx --maxWorkers=1 --reporter=verbose` 均退出 0。

**验证边界。** 使用临时实例、合成账号和受控模型。未验证浏览器视觉、物理设备、真实外部服务、Linux 专属进程强杀恢复、第三方应用及长时压力。旧服务缺少成员版本且重邀前后名单完全一致时，旧客户端组合的确认框保护不在本次通过范围。
