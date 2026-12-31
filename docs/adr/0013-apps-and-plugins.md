# 由服务实例管理托管内容，按用户授权调用插件

用户希望助手能创建平台未预置的应用，并在换设备后接着使用。三端共用 Web 界面，助手生成的交互和任务逻辑在受控环境中运行。服务实例负责用户选择托管的内容，各人独立管理外部账号和设备授权。[本机与托管边界](0016-local-first-apps.md)

Pi Roam 的插件可以包含受信任的服务端代码。这里把创建应用、开放插件和授予个人访问权分开，分享应用也无需交出创建者的凭据。部署者负责装配业务模块，应用调用工具时沿用现有的授权与隔离机制。[Pi Roam 插件](https://github.com/earendil-works/pi/blob/6549fef836a13f6e9e8a073761c809616e5dd19a/apps/roam/docs/plugins.md#L18-L28) · [业务模块](0009-domain-modules.md) · [工具授权与隔离](0006-sandboxed-agent-skills.md)
