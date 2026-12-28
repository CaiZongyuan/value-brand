# Value Brand

Value Brand 是可独立部署的 Agent 应用模板，首个案例服务于高净值女性社群。用户和管理员都能在 Web、Electron 和 Android 使用个人助手、私聊和群聊。管理员可以从同一客户端进入管理面板，让 Agent 分析业务数据。

**当前阶段为产品设计和技术验证。** 仓库提供设计文档、架构决策和开发技能。可部署应用、桌面安装包和 Android APK 将按开发计划交付。

## 从这里开始

- 了解产品场景、两种角色和私人信息的边界。[产品设计](docs/product.md) · [领域术语](GLOSSARY.md)
- 查看通用能力与业务模块怎样拆分，以及每个阶段的验收条件。[开发计划](docs/development-plan.md)
- 了解三端如何连接同一 Server、中国大陆部署、手机号与微信登录。[连接与认证](docs/connection-and-auth.md)
- 了解人和 Agent 怎样互相邀请、参与群聊及使用工具。[群聊设计](docs/group-chat.md)
- 查看已完成的验证和技术选择依据。[跨端验证](docs/client-feasibility.md) · [架构决策](docs/adr/)

## 用于另一个领域

在 GitHub 选择 **Use this template** 创建独立仓库。先确定目标领域的用户任务、数据来源和运营指标，再按照[模块边界](docs/adr/0009-domain-modules.md)规划页面、数据、工具与报表。账号、通信、Agent 执行和授权由通用核心承载。

开发技能位于 [.agents/skills](.agents/skills/) 和 [.claude/skills](.claude/skills/)，来源与版本见 [skills-lock.json](skills-lock.json)。本地精读的外部仓库放在 `.references/`，由 Git 忽略。
