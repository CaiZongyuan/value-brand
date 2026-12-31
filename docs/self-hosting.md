# 在 Linux 上部署 Fioly

在 Linux amd64 主机上准备 Docker Engine、Compose 插件 2.30+、Bash 4.3+、Git、OpenSSL、flock、cmp 和 GNU coreutils。用部署账号执行 `docker info` 和 `docker compose version` 检查权限和版本。安装使用 [GHCR 镜像](https://github.com/CaiZongyuan/value-brand/pkgs/container/value-brand)和仓库里的脚本。新装会检测镜像能力，支持内置 SSE 时只需 App，v0.7.0 等旧镜像自动加装 Centrifugo。升级沿用原通知通道。[旧版兼容与切换](#旧版兼容与切换)

## 首次安装

将域名指向主机，给 HTTPS 反向代理开放 80、443。App 使用回环端口 4310，Centrifugo 另需回环端口 8000。默认社群模板（`MODULES=community`）使用 SQLite 和本地附件，登录和真人通信可以先于模型配置。用运行服务的同一账号执行以下命令。

~~~bash
git clone https://github.com/CaiZongyuan/value-brand.git
cd value-brand
bash deploy/vivian.sh install
bash deploy/vivian.sh status
~~~

选择空白模板时，将上面的 `install` 一行换成以下命令。需要其他设置时，先在这份独立配置中修改。私有 RustFS 和 Cloudflare R2 配置见[附件存储](../packages/files/README.md#附件存储)。

~~~bash
install -m 600 deploy/app.env.example "$HOME/vivian.env"
sed -i 's/^MODULES=.*/MODULES=empty/' "$HOME/vivian.env"
VIVIAN_CONFIG="$HOME/vivian.env" bash deploy/vivian.sh install
~~~

安装时依次输入站点地址（如 `https://vivian.example.com`）、管理员邮箱和 12 至 128 字符的密码。脚本生成独立的登录和网关密钥，通过标准输入把管理员凭据交给一次性容器。密码只写入容器内的临时文件。自动部署可提前设置 `VIVIAN_URL`、`VIVIAN_ADMIN_EMAIL`、`VIVIAN_ADMIN_PASSWORD_FILE`，密码文件由部署者保管，用完删除。[账号初始化约定](../packages/auth/README.md)

默认安装最新稳定版。也可执行 `bash deploy/vivian.sh install v0.7.0` 指定已发布的版本。脚本核对 Web、`/api/health` 和 `/api/server-info`，成功后打印 `Ready` 和 `REALTIME`。按显示的通道配置下方反代。旧版 beta 实例执行 `bash deploy/vivian.sh update` 可转到稳定通道。升级前保留实例定制的 Compose 映射。

默认实例目录是 `$HOME/.local/share/vivian`。自定义位置时，在首次安装和以后的每次操作前导出同一个 `VIVIAN_HOME`。每个实例独立生成 Compose 项目名。多实例同机时，安装前为每个实例设置独立的 `VIVIAN_APP_PORT`，同步修改反向代理的目标端口。

### HTTPS 与实时连接

在宿主机的 Caddy 配置中加入[站点配置](../deploy/Caddyfile)，将示例域名改为安装时的域名，验证配置后重新加载 Caddy。Web、API 与 `/api/realtime/events` 共用同一个 HTTPS 入口，全部转发到 `127.0.0.1:4310`。代理应实时转发 `text/event-stream`，关闭响应缓存和缓冲，读取超时留足至少两个 15 秒心跳。

`REALTIME=sse` 时，确认 `/api/server-info` 的 `capabilities.realtimeSse` 为 `true`。`REALTIME=centrifugo` 时，按下节启用 WebSocket 路由。使用管理员账号进入「我的 → 管理面板 → 邀请会员」，创建邀请。第二人在另一台设备打开邀请链接、注册并登录。两人互发私聊，再让一端断线，另一端发送一条新消息，确认重连后可以补齐。[邀请与登录](../packages/auth/README.md#邀请会员入驻) · [连接与认证](connection-and-auth.md)

### 旧版兼容与切换

需要为旧客户端提供 WebSocket 时，首次安装或在已有实例上运行 `VIVIAN_REALTIME=centrifugo bash deploy/vivian.sh install`。此模式在 App 旁启动 [Centrifugo](../deploy/compose.centrifugo.yaml)，支持 SSE 的客户端仍使用 App。首次启用时生成独立的连接签名和发布密钥。多实例同机可在这一步指定 `VIVIAN_WS_PORT`（默认 8000）。在 Caddy 示例中启用 `/connection/websocket` 的精确匹配，将这个路径转发到对应的回环端口。发布接口仅供 App 在 Compose 内网访问。

`install` 和 `update` 优先使用显式的 `VIVIAN_REALTIME`，其次沿用已安装通道、端口和密钥。只有首次安装且未指定通道时才按镜像自动选择。旧部署记录缺少 `REALTIME` 时沿用原来的单文件 Compose 和 Centrifugo。显式选择 SSE 而镜像缺少该能力时，脚本在启动或停机前退出。可换用支持 SSE 的镜像，或以 `VIVIAN_REALTIME=centrifugo` 重试原命令。

确认服务端和所有在用客户端都支持 SSE，排空旧通道的待发通知，再运行 `VIVIAN_REALTIME=sse bash deploy/vivian.sh install`。检查两端重连和补拉后撤下 WebSocket 反代。若旧客户端仍需要后台提示，可重新启用兼容模式并恢复反代。[通知迁移条件](agent-platform-plan.md#实时通知)

切换通道可与 `update` 一起执行。即使镜像版本相同，切换也会短暂停机、自动备份并在新卷上验证。切换到 SSE 后，新版本目录只保留 App 和可选网关所需的配置。重新启用兼容模式会生成新的通知密钥。需要原密钥和原配置时，按[更新和恢复](#更新和恢复)回到对应备份。

### 从源码运行 Compose

自行构建时用仓库根目录的 [compose.yaml](../compose.yaml)。它使用根目录 `.env`、Compose 项目的 `data` 卷和回环端口 4310。这个项目的备份与更新由部署者管理。已有项目沿用原项目名、数据卷和密钥。

首次部署到空卷，在权限为 600 的 `.env` 中设置 `NODE_ENV=production`、`BETTER_AUTH_URL=https://你的域名`、`MODULES=community` 或 `MODULES=empty`、`MODEL_GATEWAY=direct`、`FILE_STORAGE=local`。为 `BETTER_AUTH_SECRET` 填入一次 `openssl rand -hex 32` 的输出。用 Bash 构建镜像，在同一数据卷上初始化首位管理员，再启动正式服务。

~~~bash
(
  set -e
  docker compose build app
  read -rp '管理员邮箱: ' email
  read -rsp '密码（12 至 128 字符）: ' password
  echo
  printf '%s\n%s\n' "$email" "$password" | docker compose run --rm --no-deps -T app \
    node --import tsx --input-type=module -e "$(<deploy/bootstrap.mjs)"
  docker compose up -d --wait app
)
~~~

后续更新先备份 `.env` 和停写后的完整 `data` 卷，再执行 `docker compose up --build -d --wait app`。本版源码镜像内置 SSE，按[HTTPS 与实时连接](#https-与实时连接)核对反代与消息补拉。

### 协作写入与回切

从本仓库 [Dockerfile](../Dockerfile) 构建的镜像默认运行 `value-brand-control --instance`。Axum 监听 4310，处理认证、邀请、注册、协作空间、本地附件、同步、消息回执和 SSE。容器内的 Node 子进程使用随机回环端口，负责初始化、Web、助手、完整聊天和其他业务。它退出时，Rust 继续处理已登录用户与新登录用户的真人消息、同步和清单，同时自动重启进程。

- `GET /api/health` 检查 HTTP 进程是否存活。Axum 返回的 `assistant` 指示私有工作进程是否在线。模型可用性另受账号和渠道配置约束。
- `GET /api/ready` 在初始化后核对业务库中的实例 ID 和连接的 `query_only` 状态，成功返回 200，失配或查询失败返回 503。它不写测试记录。磁盘容量、附件卷权限和真实写入另通过预检及双端消息验证。
- 安装包的 Compose 同时核对 Web 入口。旧镜像在未知接口返回 401 或 404 时沿用 `/api/health`。排查 503 时先核对卷、实例身份及原密钥，再恢复对应版本的备份。

本机开发命令 `pnpm dev` 默认使用 `hono`。启用 Rust 时，在仓库根目录用 [huacnlee/cargo](https://huacnlee.github.io/cargo/) 执行 `cargo -Vv` 和 `cargo build --locked -p value-brand-control`，在启动环境中设置 `VALUE_BRAND_SPACE_WRITER=rust`，再运行 `pnpm dev`。开发模式默认查找 `target/debug`，生产模式查找 `target/release`。运行其他路径下的构建时，用 `VALUE_BRAND_SPACE_BINARY` 指向可执行文件。

切换前暂停新提交并等待在途请求结束。使用本版镜像回切时，在 `$VIVIAN_HOME/current/app.env` 中设置 `VALUE_BRAND_SPACE_WRITER=hono`，运行 `bash deploy/vivian.sh install` 和 `bash deploy/vivian.sh status`。镜像将用 Hono 启动整个服务。两种模式共用 SQLite、账号、附件和回执。核对已有账号能读取最新清单、旧请求重试只生效一次、已移除的成员仍无法打开。恢复 Rust 时改回 `rust` 并重复以上步骤。[回切验证](../tests/compat/instance.ts)

在维护窗口独立运行核心服务时，先停止完整实例。以原环境变量执行 `value-brand-control --serve /data/app.sqlite 127.0.0.1:4310`。此模式需要已初始化的数据库、原登录密钥和附件目录。完整的 Web 页面、模型、计划任务、远端对象存储和社群扩展随完整实例恢复。升级前备份整个数据卷，保存多渠道直连配置的实例须同时恢复同一份 `model-channels.key` 和业务库。

### 社群查票设备

管理员打开「管理面板 → 社群执行设备」，选择活动、设备和票务账号别名，取得一次性配对码。在值守电脑的仓库目录安装依赖，将 `FIOLY_COMMUNITY_SERVER` 设为实例 HTTPS 源，`FIOLY_COMMUNITY_ACCOUNT` 设为相同的账号别名。`FIOLY_COMMUNITY_TICKETS_URL` 指向票务 HTTPS 接口，`FIOLY_COMMUNITY_TICKETS_TOKEN` 由值守电脑本地提供。该接口接收 `GET ?eventId=…`，返回形如 `{"remaining":3}` 的 JSON。

执行 `pnpm exec tsx scripts/community-device.ts pair` 输入配对码，再执行 `pnpm exec tsx scripts/community-device.ts run` 持续值守。`once` 只检查一次。设备凭据和未确认回执默认保存在该电脑的 `~/.fioly/community/device.sqlite`。同机多台登记设备分别指定 `FIOLY_COMMUNITY_STATE`。管理员退出个人账号后设备继续值守，可在原面板暂停或撤权。活动开场后授权到期。[设备入口](../scripts/community-device.ts)

### 可选的腾讯云公网 IP 直连

域名可以继续走 Cloudflare。直连入口由腾讯云主机上的反向代理提供，两个入口共用同一套 App、账号和数据。下文用文档示例地址 `203.0.113.8:8443`，部署时换成这台主机的固定公网 IP 和实际 HTTPS 端口。

1. 准备客户端系统信任的证书链和私钥，确认证书的 `subjectAltName` 包含该公网 IP 的 `IP Address` 项。仅覆盖域名的证书和 Cloudflare Origin CA 证书无法在普通客户端验证该 IP。按签发方要求设置自动续期，换证后重新加载 Caddy。腾讯云安全组和主机防火墙只需为直连增加选定的 TCP 端口。Compose 端口继续绑定回环地址。直连请求绕过 Cloudflare，访问限制与限流应在源站实施。
2. 按[示例](../deploy/Caddyfile)启用 IP 站点，填入证书路径和现有实例的回环端口。IP 客户端通常省略 TLS SNI。如果公网 IP 经 NAT 映射到主机内网地址，在 Caddy 顶部的全局选项中合并示例的 `default_sni`，确保无 SNI 时返回 IP 证书。若域名已用 Cloudflare Tunnel 转发，只需加入 `(vivian_routes)` 和 IP 站点及所需的全局选项。执行 `caddy validate --config /etc/caddy/Caddyfile` 后重新加载 Caddy。
3. 在 `$VIVIAN_HOME/current/app.env`（默认 `$HOME/.local/share/vivian/current/app.env`）加入下面的配置。首次安装则写入 `VIVIAN_CONFIG` 指定的文件。已有 `TRUSTED_ORIGINS` 时在同一行用英文逗号追加，使用完整 HTTPS 源，省略末尾斜线和默认的 443 端口。`BETTER_AUTH_URL` 继续使用原域名。App 直接读取该列表。启用旧版兼容时，[部署脚本](../deploy/vivian.sh)通过 [Compose 覆盖文件](../deploy/compose.direct.yaml)将明确列出的 HTTPS IP 源同步给 Centrifugo。

~~~dotenv
TRUSTED_ORIGINS=https://203.0.113.8:8443
~~~

执行 `bash deploy/vivian.sh install` 应用配置，随后执行 `bash deploy/vivian.sh status`。已有实例沿用已锁定镜像。使用包含新登录页的客户端或 Web 镜像即可手填 IP。启用兼容模式后，旧客户端可输入完整 HTTPS 地址。让 `REALTIME_URL` 留空，旧客户端会使用相同来源的 `/connection/websocket`。

在外网设备上先检查证书和两个入口的 `/api/server-info`。下面第一条命令要求证书链和 IP 均通过校验，第二条显示证书的有效期和 IP 项。确认两个入口返回的实例 `id` 相同后再登录。

~~~bash
openssl s_client -connect 203.0.113.8:8443 -noservername -verify_ip 203.0.113.8 -verify_return_error -brief </dev/null
openssl s_client -connect 203.0.113.8:8443 -noservername </dev/null | openssl x509 -noout -dates -ext subjectAltName
~~~

登录页展开当前服务地址，填 `203.0.113.8:8443` 或 `[2001:db8::8]:8443`，省略端口时使用 443。核对显示的 IP、端口和实例名，重新输入密码并登录。直连时 API 与 SSE 共用 HTTPS 入口，兼容模式下的 WSS 连接同一 IP 和端口。分别从域名和 IP 登录同一账号，在两台设备间验证消息与实时更新。客户端记住登录成功的地址，退出后可展开地址选择「恢复默认地址」。安装版使用产品预设，Web 默认回到当前站点。从域名页面跨源连接 IP 时，刷新后需重新登录。需要使用同源 Cookie 的 Web 用户可直接打开 IP 站点。

撤销直连时，先切回域名。从 `TRUSTED_ORIGINS` 移除 IP，重新执行 `install`，撤下 IP 站点和对应的 `default_sni`，重新加载 Caddy，再关闭专用端口。

### 模型和文件

`VIVIAN_CONFIG` 是首次复制的配置文件。后续修改 `$VIVIAN_HOME/current/app.env`（默认 `$HOME/.local/share/vivian/current/app.env`），再执行 `bash deploy/vivian.sh install` 应用配置。每行填写一个 `KEY=value`，值按原文读取，外层引号也会成为值的一部分。重复安装沿用已锁定的版本、实例密钥与账号。保管好配置原件和实例目录。

- **直连**　保留 `MODEL_GATEWAY=direct`，设置 `MODEL_PROVIDER=openai` 或 `anthropic`，填写 `MODEL_ID`、`MODEL_API_KEY` 和服务端可访问的 `MODEL_BASE_URL`。模型可以稍后接入，先验证登录和通信。[模型配置](../packages/model-gateway/README.md)
- **可选 New API**　设置 `MODEL_GATEWAY=new-api` 并重跑安装，启动带独立数据卷的网关。App 默认通过 `http://new-api:3000` 访问。用 `status` 找到项目名，在主机上执行 `docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' 项目名-new-api-1` 获取内网 IP。从管理电脑执行 `ssh -L 13000:内网IP:3000 部署账号@主机`，访问 `http://127.0.0.1:13000/setup`。配置渠道、定价和限权令牌后关闭隧道，把 `NEW_API_ADMIN_TOKEN`、供应商与模型名写入应用配置，再重跑安装。[网关配置与余额核对](../packages/new-api/README.md)
- **文件**　`FILE_STORAGE=local` 将本地文件与数据库放在 App 的 `/data` 卷。接入私有对象存储时改为 `FILE_STORAGE=s3`，填写 `S3_ENDPOINT`、`S3_BUCKET`、`S3_REGION`、`S3_ACCESS_KEY_ID`、`S3_SECRET_ACCESS_KEY`。对象存储由部署方单独启用版本与备份，迁移或回退时应同步恢复对应对象版本。脚本的归档覆盖本机两个卷，外部桶中的对象需要单独保护。

### 在 Fioly 中配置 New API

网关完成初始化后，给 Fioly 的 `NEW_API_ADMIN_TOKEN` 授予 `user:read` 与 `user:write`，用于账号和额度。`NEW_API_CHANNEL_TOKEN` 管理渠道，授予 `channel:read`、`channel:write`、`channel:sensitive_write`、`channel:operate`。要在 Fioly 内配置按次价格，另给 `NEW_API_PRICING_TOKEN` 授予 `option:read`、`option:write`。保留读取密钥原文的权限给网关所有者。仅在实例的 `app.env` 保存这些令牌。

需要独立控制台地址时，给 New API 在生产 Compose 中配置回环映射 `127.0.0.1:4392:3000`，通过 HTTPS 反代或 Cloudflare Tunnel 将独立域名转发到该端口。完成管理员初始化，关闭公开注册并确认匿名访问渠道列表返回 401 后再发布。`NEW_API_CONSOLE_URL` 填入对外 HTTPS 地址。应用仍通过私网中的 `NEW_API_URL` 通信。重跑 `bash deploy/vivian.sh install` 使配置生效。

1. 打开「管理面板 → 模型账户 → New API → 新增渠道」。填写渠道名称、协议、上游根地址和密钥，读取上游模型并勾选，或者手填模型 ID。核对后确认保存。更换地址或协议时需重新输入密钥。多密钥、特殊分组和其他协议使用「打开控制台」配置。
2. 保存后立即同步。在 New API 独立控制台修改渠道时，后台默认每分钟刷新。管理员可选择「立即同步」、暂停自动同步或修改默认模型。首次启用渠道管理时默认开启自动同步，`NEW_API_AUTO_SYNC=0` 可调整初值。设置和最后一次成功目录保存在实例数据库中。
3. 在下方给个人、社群公共助手或运营助手配置模型及月预算。先给缺价模型定价，再按美元设置额度。按次价格由网关同步，既有 Token 限制仍可用。同步失败时保留上次成功的目录，在网关恢复后可重试。
4. 在「我的 → 会员与方案」为免费、VIP 和 VIP Pro 选择模型及每日额度，检查是否也要应用到以前注册的会员，再统一保存。每日额度按北京时间零点重置，原有月度上限按 UTC 自然月计算。手工配置过的个人模型清单仍是授权上限。New API 的按日补额需要网关价格，首次获准调用时会自动开通账号、设置模型并补齐余额。
5. 在「邀请会员」选择开放注册或仅凭邀请码，默认仅凭邀请码。申请人从「我的 → 会员中心」提交申请，管理员核对后指定期限。方案价格以美元计，展示周期为 30 天。费用由运营方自行收取，确认申请会立即变更权益。

### 私有连接和旧版部署

1. 在支持密钥登录的 Windows 管理机上，从仓库根目录执行 `.\deploy\new-api.ps1 -Server your-ssh-alias`。脚本在 SSH 主机上定位默认实例的网关容器，建立只监听本机的端口转发。打开 `http://127.0.0.1:13000/console/channel`。关闭隧道时使用脚本打印的进程号，容器重建后可重新连接。
2. 在 New API 添加上游渠道，选择 `default` 分组，填写供应商、接口地址和密钥，启用聊天模型并设置计费倍率。先在渠道管理中测试连接。
3. 服务器进入部署目录执行 `bash deploy/vivian.sh sync-models`。若部署路径为 `~/vivian-server`，也可在 Windows 运行 `.\deploy\new-api.ps1 -Server your-ssh-alias -SyncModels`。可用 `-DefaultModel 模型ID` 选择默认模型。
4. 打开 Fioly 的「管理面板 → 模型账户」，给需要使用的个人、社群公共助手、运营助手选择模型并确认分配 Quota 和每月 Token 限额。检查新请求的用量和余额。

旧版 `sync-models` 读取内置网关的定价目录，目录改变时短暂重建应用容器。启用面板后以面板的同步快照和默认模型为准。模型上下文窗口、推理参数等仍可在[手动模型目录](../packages/model-gateway/README.md)中设置。

### 主机已经导入镜像时

若 Docker 守护进程拉取受阻，可先在另一主机拉取并导出完整镜像，再在目标机器导入。用 `docker image inspect 仓库@sha256:摘要` 核对主镜像和依赖。设置 `VIVIAN_PRELOADED=1` 后，安装与更新将用 `docker buildx imagetools inspect` 在线解析标签，再从本机按摘要读取镜像并验证版本。缺少相应的镜像时，先完成导入再更新。

## 更新和恢复

在仓库目录中执行以下命令更新到最新稳定版。先确认可用空间能容纳一份完整备份和一套新卷。可用 `df -h "${VIVIAN_HOME:-$HOME/.local/share/vivian}"` 和 `docker system df -v` 核对主机与 Docker 的存储。

~~~bash
bash deploy/vivian.sh update
~~~

| 命令 | 行为 |
| --- | --- |
| `bash deploy/vivian.sh status` | 查看项目、通道、实际版本、锁定的镜像摘要和容器状态 |
| `bash deploy/vivian.sh update v0.7.0` | 指定已发布的目标版本。检查通道、版本、Linux amd64 和镜像摘要，拒绝降级和同版本改写 |
| `bash deploy/vivian.sh backup` | 短暂停机，保存一致恢复点并启动原版本，打印备份目录 |
| `bash deploy/vivian.sh rollback` | 使用本次换版前自动生成的恢复点，同时还原镜像、配置和数据 |
| `bash deploy/vivian.sh rollback /path/to/backup` | 恢复指定的可信备份。可在空实例目录上执行 |

每次拉取都将候选标签解析为 `ghcr.io/caizongyuan/value-brand@sha256:…`，并在 `current/release.env` 保存锁定信息。脚本按实例加独占锁。停机前检查 Compose、镜像、端口和启动配置。预检在断网的一次性容器内创建临时数据库，关闭任务执行，用候选镜像自己的 `/api/server-info` 检查通道。外部模型、对象存储、DNS 和 TLS 需在对应环境另行验证。

再次运行 `install` 沿用已锁定的镜像。当前脚本在成功安装后用 `current/.applied.env` 保存生效的应用配置。旧脚本创建的实例先在配置有效时运行一次 `bash deploy/vivian.sh install` 建立这份副本。以后编辑 `current/app.env` 再安装，脚本会短暂停写、备份原配置与数据，在新卷上应用修改。同版本、同通道沿用原 Compose 文件。预检退出时可继续修改 `app.env`，原服务继续运行。若已进入换版阶段，启动失败时脚本自动恢复原配置和原卷。

换版会暂停服务。预留一份完整备份和一套新卷所需的额外磁盘空间。脚本停止写入，把实例标识所在的业务库、Pi 执行库、本地附件与 New API 卷一并存入 `backups/时间-随机值/data.tar`。同一目录保存密钥、模型配置、镜像锁、Compose 和 `SHA256SUMS`。限制访问并将完整目录加密复制到独立介质。保留相应的镜像摘要和部署脚本版本。

用新版脚本恢复以下三种备份。它会按备份的 `release.env` 选择文件清单，停机前校验全部文件。恢复时以备份中的通道为准，恢复后再按需切换并核对 Caddy 路由。

| 备份记录 | 通知配置 |
| --- | --- |
| `REALTIME=sse` | App 内置通知，使用基础 `compose.yaml` |
| `REALTIME=centrifugo` | 同时恢复 `compose.centrifugo.yaml` 和 `centrifugo.json` |
| 旧备份缺少 `REALTIME` | 恢复原来包含两个服务的 `compose.yaml` 和 `centrifugo.json`，沿用原密钥与端口 |

脚本把归档恢复到新卷，候选服务在新卷上启动并迁移。健康检查通过后切换 `current` 并释放旧卷。失败时自动恢复原版本和原卷。异常中断后先执行 `status`，若提示中断，执行 `install` 继续恢复。回滚会把数据还原到选定时间点，脚本会先备份当前状态，方便找回期间新增的记录。恢复旧数据后，按执行回执核对已发出的设备操作和网关扣款。

在隔离主机复验备份时，使用全新的 `VIVIAN_HOME` 和独立 Docker 环境，限制外部模型、设备与存储访问，避免待执行任务重复触发。执行带目录参数的 `rollback`，核对原管理员、实例标识、历史消息、附件内容及待办。启用了网关的实例还需核对网关数据库和余额。

### 失败后重试

先用 `bash deploy/vivian.sh status` 查看项目、版本、通知通道、待应用的配置、容器健康和端口。排障时可分享这些字段，实例路径、域名、配置文件、凭据和完整日志留在本机。

| 现象 | 下一步 |
| --- | --- |
| 首装提示 4310 或 8000 被占用 | 选择两个可用端口，如 `VIVIAN_APP_PORT=14310 VIVIAN_WS_PORT=18000 bash deploy/vivian.sh install`，按实际端口调整反代。已有实例按 `current/instance.env` 中的端口排查占用 |
| 缺少 S3 参数或候选配置预检失败 | 按提示补齐对应文件中的字段，再执行原命令。若要放弃本次修改，可用下方命令恢复生效配置 |
| 下载失败 | 用 `docker pull --platform linux/amd64 ghcr.io/caizongyuan/value-brand:stable` 检查网络、权限和可用空间。指定版本时换成对应标签，成功后再执行原命令 |
| 换版中断或提示 `Interrupted operation` | 先排除磁盘或 Docker 故障，再用 `bash deploy/vivian.sh install` 恢复原服务。运行 `bash deploy/vivian.sh status` 并核对登录、消息与附件 |
| 备份校验失败或实例密钥丢失 | 找到包含原密钥和校验清单的完整可信备份，按上面的 `rollback /path/to/backup` 恢复到独立实例目录，核对数据后再切换反代 |

下面的命令会覆盖尚未应用的 `app.env` 修改。旧实例若缺少 `.applied.env`，先从该实例的有效配置副本恢复 `app.env`。

~~~bash
config_dir="${VIVIAN_HOME:-$HOME/.local/share/vivian}/current"
cp -- "$config_dir/.applied.env" "$config_dir/app.env" && bash deploy/vivian.sh install
bash deploy/vivian.sh status
~~~

## 构建和发行

服务端可以单独发版。给通过演练的提交创建与根版本对应的 `server-vX.Y.Z` 标签，推送到主仓库后只运行服务端工作流。镜像版本仍为 `vX.Y.Z`。以后同版本的客户端标签须指向同一份源码。若需要改动代码，使用递增版本号。

[Fioly server image](../.github/workflows/server-release.yml) 支持手动演练和主仓库新建 `v*` 版本标签。版本沿用[根版本校验](../scripts/release/version.mjs)。手动运行用只读仓库权限构建并测试 Linux amd64 镜像，在 Actions 留存两天的 `server.tar` 和运行摘要中的 SHA-256。下载后校验摘要，执行 `docker load -i server.tar` 和 `bash deploy/test.sh vivian:candidate` 可复测。

新建与根版本一致的标签时，独立发布作业取得 `packages: write`，核对提交和已演练的镜像包，向 GHCR 写入 `vX.Y.Z` 与 `stable`。旧版本重跑会保护较新的通道。GitHub Releases 和 Latest 由[客户端发行流程](release.md)管理。维护者需给主仓库 Actions 授予对应 GHCR 包的写权限，并在首次发布后确认软件包可公开拉取。私有包需部署账号先用有读取权限的凭据登录 GHCR。

也可在仓库根目录本机复验。演练使用随机项目、临时目录、回环动态端口和本地候选镜像模拟通道。覆盖缺少配置、端口占用、S3 参数缺失、诊断脱敏和同版本配置失败恢复。空白、社群模板分别验证首启、同版本重入、并发锁、跨通道拒绝、带数据升级、迁移破坏数据后的自动恢复、手动回滚和空目录恢复。核对原登录会话、消息、附件、待办、通知序号及游标补拉。

~~~bash
docker build --platform linux/amd64 -t vivian:candidate .
bash deploy/test.sh vivian:candidate
~~~

兼容演练需要本地 Centrifugo 镜像、上一版仓库的 `deploy/` 目录和对应的本地应用镜像。下面的命令通过旧脚本安装、备份，再使用新脚本升级、切换通知通道并恢复。演练同时检查 WebSocket 连接、账号频道投递与可信 IP 来源。

~~~bash
bash deploy/test.sh vivian:candidate /path/to/previous/deploy vivian:previous
~~~
