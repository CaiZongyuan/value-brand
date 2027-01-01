# Value Brand 开发入口

- 开发、评审或改动用户行为时，先查 [docs/PRODUCT.md](docs/PRODUCT.md) 的对应场景。产品规则只在这里维护。验收以 P8 和 P9 为准。
- 涉及接口、持久化、权限或任务恢复时，查 [docs/ARCHITECHTURE.md](docs/ARCHITECHTURE.md)。群聊读 A5，记忆读 A6，持续任务和设备操作读 A7。术语见 [GLOSSARY.md](GLOSSARY.md)。
- 启动并行开发时，PM 按[开发批次和交付约定](docs/development-plan.md)分配子代理与独立 Git worktree。先核对分支、基线和写入范围，子代理只在分配的工作树内实现和验证。PM 负责合并后复验、记录集成证据以及 M1.5 的 Ship 视频。
- 本地 Rust 开发使用 [huacnlee/cargo](https://huacnlee.github.io/cargo/)，以 `cargo -Vv` 核对版本。此机各工作树可将主工作树的 `.cache/huacnlee-cargo` 放在当前进程 PATH 首位，沿用共享构建缓存与自动回收。
- 改 UI 前，先从用户提供的 [AppLlama](https://appllama.io/animations)、[Collect UI · Framer](https://collectui.com/designs/framer-ui-design-inspiration) 或 [Affect UI](https://www.affectui.com/) 中选取相关案例。在对话中展示原图或关键帧、出处链接和拟借鉴的细节，再开始实现。用户特别喜欢 [Garden Daylight Onboarding](https://appllama.io/r/ye2f7n) 的柔焦花园、自然光和细腻纹理。
- 颜色、材质、字体、圆角、动效和组件形态以 [Fioly Air 设计语言](docs/design-language.md) 为准，Web、Desktop、Android 与 iOS 共用同一组 token。
- 变更 UI 时使用仓库的 [ui-sdk 技能](.agents/skills/ui-sdk/SKILL.md)。接入账号和通信时查[验证记录](docs/connection-and-auth.md)，修改群聊时运行[群聊回归检查](docs/group-chat.md)。

## Axum Contract Verification

- Verify HTTP API changes against the standalone Rust control plane (`value-brand-control --instance`): run `pnpm run smoke` for the smoke suite, `pnpm run check:api` for all 14 `.jsonl` contract suites (375 steps), or `node scripts/run-jsonl.mjs <suite.jsonl> --base-url <url>` against a running instance.
- Run `pnpm run audit:no-hono` to confirm zero Hono code or direct dependencies remain in the repository.
