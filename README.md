# Value Brand

Value Brand 是可独立部署的 Agent 应用模板，首个案例服务于高净值女性社群。

**当前阶段为产品设计和技术验证。** 仓库提供设计文档、架构决策和开发技能。可部署应用、桌面安装包和 Android APK 将按开发计划交付。

## 从这里开始

- [PRODUCT.md](docs/PRODUCT.md) 是唯一产品依据，包含用户流程、角色、群聊、记忆、持续任务及 M1.0 至 M1.5 验收场景。
- [ARCHITECHTURE.md](docs/ARCHITECHTURE.md) 规定运行拓扑、模块接口、消息处理、授权与恢复行为。
- [开发计划](docs/development-plan.md) 记录 PM 与子代理的并行分工、Git worktree、集成结果和 M1.5 Ship 视频交付。
- [领域术语](GLOSSARY.md) · [架构决策](docs/adr/) · [开发代理入口](AGENTS.md)
- [跨端验证](docs/client-feasibility.md) · [认证与通信联调](docs/connection-and-auth.md) · [群聊回归检查](docs/group-chat.md)

## 用于另一个领域

在 GitHub 选择 **Use this template** 创建独立仓库。先确定目标领域的用户任务、数据来源和运营指标，再按照[模块分工](docs/ARCHITECHTURE.md#a2-模块分工)规划页面、数据、工具与报表。

开发技能位于 [.agents/skills](.agents/skills/) 和 [.claude/skills](.claude/skills/)，来源与版本见 [skills-lock.json](skills-lock.json)。Git 忽略本地参考源码 `.references/` 和开发工作树 `.worktrees/`。
