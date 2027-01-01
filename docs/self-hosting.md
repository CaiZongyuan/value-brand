# 在 Linux 上部署 Fioly

Fioly 服务端已全面切换为独立纯 Rust（Axum）控制面 `value-brand-control`：单进程直接托管 Web SPA、认证、私聊/群聊、协作空间、本地/S3 附件、同步、SSE 与后台任务；仅在发生真实 LLM 助手回合时按需拉起独立 `pi-worker.min.mjs`（Node 24），空闲后自动回收到 0 个工作进程。

在 Linux amd64 主机上提供两种生产部署方案：

- **方案一：裸机 `systemd` + `fioly` CLI（推荐）** —— 零 Docker 依赖，单静态 musl 控制面 + 独立私有 Node 24（仅首次安装且不污染全局 Node），每次升级仅下载约 20 MB 压缩包，2 秒一键 `fioly update` 并自动完成 WAL 在线备份与失败自动回滚。
- **方案二：Docker Compose（`deploy/vivian.sh`）** —— 适合 1Panel、容器化宿主机或需与旧版 Centrifugo 兼容部署的场景。

将域名指向主机，给 HTTPS 反向代理开放 80、443。两种方案默认均在回环端口 `127.0.0.1:4310` 提供服务，共用同一套 [Caddy 站点配置](../deploy/Caddyfile) 与业务数据结构。

---

## 方案一：裸机 `systemd` + `fioly` CLI（推荐）

在 Linux amd64 主机上准备 `systemd`、Bash 4.3+、`curl`、`tar`、`gzip`、`sha256sum`、`openssl`、`flock`（常见 Debian / Ubuntu / Rocky / AlmaLinux 均已自带）。

### 首次安装

从最新的 GitHub Release（或本仓库 `deploy/fioly.sh`）获取管理脚本并执行安装：

~~~bash
curl -fsSL https://github.com/CaiZongyuan/value-brand/releases/latest/download/fioly.sh -o /tmp/fioly.sh
sudo bash /tmp/fioly.sh install
fioly status
~~~

安装过程自动完成以下工作：

1. 从 GitHub Releases 下载最新 `fioly-server-vX.Y.Z-linux-amd64.tar.gz` 与 `.sha256` 并严格校验 SHA-256（也可指定版本如 `sudo bash /tmp/fioly.sh install v0.9.0`）。
2. 在 `/opt/fioly/runtime/node` 一次性准备好私有 Node 24 运行时（若系统已有 Node 24+ 则在私有目录内建立符号链接；否则自动从 `nodejs.org` 下载并支持 `npmmirror.com` 镜像回退，绝不修改全局 Node）。
3. 创建专用无登录系统用户 `fioly`，在 `/etc/fioly/fioly.env`（权限 `600`）生成独立登录与网关密钥（重装时自动保留既有配置与密钥）。
4. 原子切换 `/opt/fioly/current` 符号链接并安装全局命令 `/usr/local/bin/fioly`。
5. 以零 Node 方式调用 `value-brand-control --bootstrap /var/lib/fioly/app.sqlite` 完成表结构初始化与首位管理员写入（临时 `0600` 凭据文件用后立即销毁）。
6. 写入加固后的 `/etc/systemd/system/fioly.service`（`User=fioly`、`ProtectSystem=strict`、`ProtectHome=true`、`PrivateTmp=true`、`NoNewPrivileges=true`、`ReadWritePaths=/var/lib/fioly`），启动服务并等待 `value-brand-control --healthcheck` 与 `/api/server-info` 全部通过。

#### 镜像加速、离线包与无人值守安装

- **国内加速镜像**：设置 `FIOLY_RELEASE_BASE` 指向镜像下载前缀（例如 `FIOLY_RELEASE_BASE=https://your-mirror/releases/download`）。
- **离线压缩包安装**：将 `fioly-server-vX.Y.Z-linux-amd64.tar.gz` 与同名 `.sha256` 上传到主机后执行 `sudo bash fioly.sh install --from-archive /path/to/fioly-server-v0.9.0-linux-amd64.tar.gz`。
- **无人值守 / 空白模板安装**：提前提供环境变量（密码文件用完即删）：

~~~bash
sudo FIOLY_URL=https://fioly.example.com \
     FIOLY_MODULES=community \
     FIOLY_ADMIN_EMAIL=owner@example.com \
     FIOLY_ADMIN_PASSWORD_FILE=/root/admin.pass \
     bash /tmp/fioly.sh install
rm -f /root/admin.pass
~~~

选择空白模板时将 `FIOLY_MODULES=empty` 传入即可；自定义端口可设置 `FIOLY_PORT=14310`。非 root 沙箱演练可使用 `--root /tmp/fioly-box` 配合 `FIOLY_NO_SYSTEMD=1`。

### 目录布局

| 路径 | 用途 |
| --- | --- |
| `/usr/local/bin/fioly` | 全局 CLI（`fioly update` 时自动随新版本自我更新） |
| `/opt/fioly/releases/vX.Y.Z/` | 不可变版本目录（含静态 `value-brand-control`、`web/`、`pi-worker.min.mjs`、`package.json`、`fioly.sh`） |
| `/opt/fioly/current` | 指向当前生效版本的原子符号链接 |
| `/opt/fioly/runtime/node` | 私有 Node 24 运行时（仅首次安装，供按需 Pi worker 使用） |
| `/etc/fioly/fioly.env` | 实例环境与密钥配置（`chmod 600`） |
| `/var/lib/fioly/app.sqlite` | SQLite 业务库（WAL 模式） |
| `/var/lib/fioly/files/` | 本地附件目录（`FILE_STORAGE=local` 时使用） |
| `/var/lib/fioly/agent/` | 助手与执行运行目录 |
| `/var/lib/fioly/backups/` | 一致性在线备份与 `SHA256SUMS`（`chmod 700`） |
| `/etc/systemd/system/fioly.service` | 加固 systemd 单元文件 |

### 常用 `fioly` 命令

~~~bash
sudo fioly update
~~~

| 命令 | 行为 |
| --- | --- |
| `sudo fioly install [version] [--from-archive <tar.gz>]` | 首次安装或在保留 `fioly.env` / 数据的前提下重装指定版本 |
| `sudo fioly update [version] [--from-archive <tar.gz>]` | 下载约 20 MB 增量包并校验 SHA-256，执行在线 WAL 备份、原子切链、自更新 CLI、重启并校验健康；**任意步骤失败自动回滚到上一版本与备份数据**；拒绝降级 |
| `fioly status` | 查看当前版本、release 路径、systemd 状态、PID、实时 `VmRSS` 内存、`/api/health`、`/api/server-info`、数据库大小与 Node 运行时 |
| `sudo fioly backup` | 通过 `value-brand-control --backup` 零停机生成一致性 WAL 备份（含 `app.sqlite`、`files/`、`agent/`、`fioly.env`、`version`、`SHA256SUMS`）并打印备份路径 |
| `sudo fioly rollback [backup-dir]` | 先校验 `SHA256SUMS`，停服清理残留 `-wal`/`-shm`，还原数据库、附件与配置，将 `current` 切回对应版本并验证健康 |
| `fioly logs [journalctl 参数...]` | 透传 `journalctl -u fioly`（如 `fioly logs -f -n 100`） |
| `sudo fioly start \| stop \| restart` | 启动、停止或重启 `fioly.service` |
| `sudo fioly migrate-from-docker [vivian-home]` | 从既有 `deploy/vivian.sh` Docker 实例无损迁移到裸机 `systemd` |

修改 `/etc/fioly/fioly.env`（如配置直连模型、S3 附件存储或 `TRUSTED_ORIGINS`）后，执行 `sudo fioly restart` 并用 `fioly status` 核对即可生效。

### 从现有 Docker 部署一键迁移到裸机 `systemd`

已有通过 `deploy/vivian.sh` 运行的 Docker 实例可直接无损迁移，原账号、会话密钥、聊天记录、本地附件与 `4310` 端口全部无缝衔接（Caddy 反代无需改动）：

~~~bash
sudo bash deploy/fioly.sh migrate-from-docker
~~~

脚本默认自动查找 `$VIVIAN_HOME`、`$SUDO_USER` 的 `~/.local/share/vivian` 或 `$HOME/.local/share/vivian`（也可显式传入路径参数），依次执行：

1. 在停服前先拉取并准备好裸机发行包与私有 Node 24，将停服窗口压到数秒内。
2. 对原 Docker `app` 数据卷与 `current/{app.env,instance.env,release.env,volume.env}` 制作带 `SHA256SUMS` 校验的迁移前安全备份。
3. 优雅停止 Docker `app` 容器（刷盘 SQLite WAL，保留 `new-api` 容器继续运行）。
4. 将卷内 `/data`（`app.sqlite`、`files/`、`agent/`、`model-channels.key`）完整复制到 `/var/lib/fioly` 并修正 `fioly` 属主。
5. 合并生成 `/etc/fioly/fioly.env`（`chmod 600`），原样保留 `BETTER_AUTH_SECRET`、`BETTER_AUTH_URL`、`NEW_API_*`、`TRUSTED_ORIGINS`、`MODULES`、`MODEL_GATEWAY` 等所有密钥与设置；若启用了 `MODEL_GATEWAY=new-api`，自动将容器内地址 `http://new-api:3000` 改写为 `http://127.0.0.1:4392`（可通过 `FIOLY_NEW_API_URL` 覆盖）。
6. 安装并启动原生 `fioly.service`，核对 `--healthcheck`、`/api/server-info` 与数据库用户/房间/消息行数。

迁移核验无误后，建议按提示执行 `docker update --restart=no <原容器名>` 避免宿主机重启后旧 Docker 容器争抢 `4310` 端口。

---

## 方案二：Docker Compose（`deploy/vivian.sh`）

在 Linux amd64 主机上准备 Docker Engine、Compose 插件 2.30+、Bash 4.3+、Git、OpenSSL、flock、cmp 和 GNU coreutils。用部署账号执行 `docker info` 和 `docker compose version` 检查权限和版本。安装使用 [GHCR 镜像](https://github.com/CaiZongyuan/value-brand/pkgs/container/value-brand)和仓库里的脚本。新装会检测镜像能力，支持内置 SSE 时只需 App，v0.7.0 等旧镜像自动加装 Centrifugo。升级沿用原通知通道。[旧版兼容与切换](#旧版兼容与切换)

### Docker 首次安装

默认社群模板（`MODULES=community`）使用 SQLite 和本地附件，登录和真人通信可以先于模型配置。用运行服务的同一账号执行以下命令。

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

默认安装最新稳定版。也可执行 `bash deploy/vivian.sh install v0.9.0` 指定已发布的版本。脚本核对 Web、`/api/health` 和 `/api/server-info`，成功后打印 `Ready` 和 `REALTIME`。按显示的通道配置下方反代。旧版 beta 实例执行 `bash deploy/vivian.sh update` 可转到稳定通道。升级前保留实例定制的 Compose 映射。

默认实例目录是 `$HOME/.local/share/vivian`。自定义位置时，在首次安装和以后的每次操作前导出同一个 `VIVIAN_HOME`。每个实例独立生成 Compose 项目名。多实例同机时，安装前为每个实例设置独立的 `VIVIAN_APP_PORT`，同步修改反向代理的目标端口。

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
    node --input-type=module -e "$(<deploy/bootstrap.mjs)"
  docker compose up -d --wait app
)
~~~

后续更新先备份 `.env` 和停写后的完整 `data` 卷，再执行 `docker compose up --build -d --wait app`。本版源码镜像内置 SSE，按[HTTPS 与实时连接](#https-与实时连接)核对反代与消息补拉。

### 旧版兼容与切换

需要为旧客户端提供 WebSocket 时，首次安装或在已有实例上运行 `VIVIAN_REALTIME=centrifugo bash deploy/vivian.sh install`。此模式在 App 旁启动 [Centrifugo](../deploy/compose.centrifugo.yaml)，支持 SSE 的客户端仍使用 App。首次启用时生成独立的连接签名和发布密钥。多实例同机可在这一步指定 `VIVIAN_WS_PORT`（默认 8000）。在 Caddy 示例中启用 `/connection/websocket` 的精确匹配，将这个路径转发到对应的回环端口。发布接口仅供 App 在 Compose 内网访问。

`install` 和 `update` 优先使用显式的 `VIVIAN_REALTIME`，其次沿用已安装通道、端口和密钥。只有首次安装且未指定通道时才按镜像自动选择。旧部署记录缺少 `REALTIME` 时沿用原来的单文件 Compose 和 Centrifugo。显式选择 SSE 而镜像缺少该能力时，脚本在启动或停机前退出。可换用支持 SSE 的镜像，或以 `VIVIAN_REALTIME=centrifugo` 重试原命令。

确认服务端和所有在用客户端都支持 SSE，排空旧通道的待发通知，再运行 `VIVIAN_REALTIME=sse bash deploy/vivian.sh install`。检查两端重连和补拉后撤下 WebSocket 反代。若旧客户端仍需要后台提示，可重新启用兼容模式并恢复反代。[通知迁移条件](agent-platform-plan.md#实时通知)

切换通道可与 `update` 一起执行。即使镜像版本相同，切换也会短暂停机、自动备份并在新卷上验证。切换到 SSE 后，新版本目录只保留 App 和可选网关所需的配置。重新启用兼容模式会生成新的通知密钥。需要原密钥和原配置时，按[Docker 更新和恢复](#docker-更新和恢复)回到对应备份。

### 主机已经导入镜像时

若 Docker 守护进程拉取受阻，可先在另一主机拉取并导出完整镜像，再在目标机器导入。用 `docker image inspect 仓库@sha256:摘要` 核对主镜像和依赖。设置 `VIVIAN_PRELOADED=1` 后，安装与更新将用 `docker buildx imagetools inspect` 在线解析标签，再从本机按摘要读取镜像并验证版本。缺少相应的镜像时，先完成导入再更新。

### Docker 更新和恢复

在仓库目录中执行以下命令更新到最新稳定版。先确认可用空间能容纳一份完整备份和一套新卷。可用 `df -h "${VIVIAN_HOME:-$HOME/.local/share/vivian}"` 和 `docker system df -v` 核对主机与 Docker 的存储。

~~~bash
bash deploy/vivian.sh update
~~~

| 命令 | 行为 |
| --- | --- |
| `bash deploy/vivian.sh status` | 查看项目、通道、实际版本、锁定的镜像摘要和容器状态 |
| `bash deploy/vivian.sh update v0.9.0` | 指定已发布的目标版本。检查通道、版本、Linux amd64 和镜像摘要，拒绝降级和同版本改写 |
| `bash deploy/vivian.sh backup` | 短暂停机，保存一致恢复点并启动原版本，打印备份目录 |
| `bash deploy/vivian.sh rollback` | 使用本次换版前自动生成的恢复点，同时还原镜像、配置和数据 |
| `bash deploy/vivian.sh rollback /path/to/backup` | 恢复指定的可信备份。可在空实例目录上执行 |

每次拉取都将候选标签解析为 `ghcr.io/caizongyuan/value-brand@sha256:…`，并在 `current/release.env` 保存锁定信息。脚本按实例加独占锁。停机前检查 Compose、镜像、端口和启动配置。预检在断网的一次性容器内创建临时数据库，用候选镜像自己的 `/api/server-info` 检查通道。外部模型、对象存储、DNS 和 TLS 需在对应环境另行验证。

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

### Docker 失败后重试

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

---

## 通用运维与功能配置

以下内容对**方案一（裸机 `systemd`）**与**方案二（Docker Compose）**均适用。配置文件路径分别对应 `/etc/fioly/fioly.env`（修改后执行 `sudo fioly restart`）与 `$VIVIAN_HOME/current/app.env`（修改后执行 `bash deploy/vivian.sh install`）。

### 纯 Rust Axum 控制面与健康检查

生产环境（裸机二进制与 [Dockerfile](../Dockerfile) 镜像）默认运行 `value-brand-control --instance`。该单一进程直接处理静态 Web SPA（含 `.br`/`.gz` 预压缩协商与 `/fioly-sandbox.html` S2 CSP 沙箱头）、认证、邀请、注册、私聊/群聊、协作空间、本地/S3 附件、同步、消息回执、SSE 与计划任务。只有当真实 LLM 助手回合触发时，内置 `PiSupervisor` 才会按需拉起独立 `pi-worker.min.mjs`（Node 24）并在空闲后自动回收到 0 进程。

- `GET /api/health` 检查控制面 HTTP 进程是否存活，并返回 `assistant` 就绪状态（模型可用性另受账号和渠道配置约束）。
- `GET /api/ready` 核对业务库可写状态与实例 ID，成功返回 200，失配或查询失败返回 503。它不写测试记录。
- `value-brand-control --healthcheck` 供 `fioly` CLI 与 Docker `HEALTHCHECK` 使用，向 `127.0.0.1:${PORT:-4310}` 探测服务健康状态并以 0/1 退出。
- `value-brand-control --bootstrap <db-path>` 无需绑定端口或 Node 进程，幂等执行 SQLite 迁移并在提供 `AUTH_BOOTSTRAP_FILE` 时写入初始管理员。
- `value-brand-control --backup <src-db> <dst-db>` 通过 SQLite 在线备份 API 在服务运行期间生成一致性 WAL 备份，校验完整性后原子落盘。
- 在维护窗口需要手动指定库路径与监听地址时，可执行 `value-brand-control --serve /var/lib/fioly/app.sqlite 127.0.0.1:4310`；备份或迁移使用多渠道直连配置的实例时，须同时保留 `model-channels.key` 与 `app.sqlite`。

### HTTPS 与实时连接

在宿主机的 Caddy 配置中加入[站点配置](../deploy/Caddyfile)，将示例域名改为安装时的域名，验证配置后重新加载 Caddy。Web、API 与 `/api/realtime/events` 共用同一个 HTTPS 入口，全部转发到 `127.0.0.1:4310`。代理应实时转发 `text/event-stream`，关闭响应缓存和缓冲，读取超时留足至少两个 15 秒心跳。

确认 `/api/server-info` 的 `capabilities.realtimeSse` 为 `true`。使用管理员账号进入「我的 → 管理面板 → 邀请会员」，创建邀请。第二人在另一台设备打开邀请链接、注册并登录。两人互发私聊，再让一端断线，另一端发送一条新消息，确认重连后可以补齐。[邀请与登录](../packages/auth/README.md#邀请会员入驻) · [连接与认证](connection-and-auth.md)

### 社群查票设备

管理员打开「管理面板 → 社群执行设备」，选择活动、设备和票务账号别名，取得一次性配对码。在值守电脑的仓库目录安装依赖，将 `FIOLY_COMMUNITY_SERVER` 设为实例 HTTPS 源，`FIOLY_COMMUNITY_ACCOUNT` 设为相同的账号别名。`FIOLY_COMMUNITY_TICKETS_URL` 指向票务 HTTPS 接口，`FIOLY_COMMUNITY_TICKETS_TOKEN` 由值守电脑本地提供。该接口接收 `GET ?eventId=…`，返回形如 `{"remaining":3}` 的 JSON。

执行 `pnpm exec tsx scripts/community-device.ts pair` 输入配对码，再执行 `pnpm exec tsx scripts/community-device.ts run` 持续值守。`once` 只检查一次。设备凭据和未确认回执默认保存在该电脑的 `~/.fioly/community/device.sqlite`。同机多台登记设备分别指定 `FIOLY_COMMUNITY_STATE`。管理员退出个人账号后设备继续值守，可在原面板暂停或撤权。活动开场后授权到期。[设备入口](../scripts/community-device.ts)

### 可选的腾讯云公网 IP 直连

域名可以继续走 Cloudflare。直连入口由腾讯云主机上的反向代理提供，两个入口共用同一套 App、账号和数据。下文用文档示例地址 `203.0.113.8:8443`，部署时换成这台主机的固定公网 IP 和实际 HTTPS 端口。

1. 准备客户端系统信任的证书链和私钥，确认证书的 `subjectAltName` 包含该公网 IP 的 `IP Address` 项。仅覆盖域名的证书和 Cloudflare Origin CA 证书无法在普通客户端验证该 IP。按签发方要求设置自动续期，换证后重新加载 Caddy。腾讯云安全组和主机防火墙只需为直连增加选定的 TCP 端口。Fioly 服务继续绑定回环地址 `127.0.0.1:4310`。直连请求绕过 Cloudflare，访问限制与限流应在源站实施。
2. 按[示例](../deploy/Caddyfile)启用 IP 站点，填入证书路径和现有实例的回环端口。IP 客户端通常省略 TLS SNI。如果公网 IP 经 NAT 映射到主机内网地址，在 Caddy 顶部的全局选项中合并示例的 `default_sni`，确保无 SNI 时返回 IP 证书。若域名已用 Cloudflare Tunnel 转发，只需加入 `(vivian_routes)` 和 IP 站点及所需的全局选项。执行 `caddy validate --config /etc/caddy/Caddyfile` 后重新加载 Caddy。
3. 在 `/etc/fioly/fioly.env`（裸机）或 `$VIVIAN_HOME/current/app.env`（Docker）中加入下面的配置。已有 `TRUSTED_ORIGINS` 时在同一行用英文逗号追加，使用完整 HTTPS 源，省略末尾斜线和默认的 443 端口。`BETTER_AUTH_URL` 继续使用原域名。

~~~dotenv
TRUSTED_ORIGINS=https://203.0.113.8:8443
~~~

裸机执行 `sudo fioly restart && fioly status`（Docker 执行 `bash deploy/vivian.sh install && bash deploy/vivian.sh status`）应用配置。在外网设备上先检查证书和两个入口的 `/api/server-info`：

~~~bash
openssl s_client -connect 203.0.113.8:8443 -noservername -verify_ip 203.0.113.8 -verify_return_error -brief </dev/null
openssl s_client -connect 203.0.113.8:8443 -noservername </dev/null | openssl x509 -noout -dates -ext subjectAltName
~~~

登录页展开当前服务地址，填 `203.0.113.8:8443` 或 `[2001:db8::8]:8443`，省略端口时使用 443。核对显示的 IP、端口和实例名，重新输入密码并登录。直连时 API 与 SSE 共用 HTTPS 入口。撤销直连时，从 `TRUSTED_ORIGINS` 移除 IP，重启服务，撤下 IP 站点和对应的 `default_sni`，重新加载 Caddy，再关闭专用端口。

### 模型和文件

配置文件按每行一个 `KEY=value` 原文读取，外层引号也会成为值的一部分。保管好配置原件和数据目录。

- **直连**　保留 `MODEL_GATEWAY=direct`，设置 `MODEL_PROVIDER=openai` 或 `anthropic`，填写 `MODEL_ID`、`MODEL_API_KEY` 和服务端可访问的 `MODEL_BASE_URL`。模型可以稍后接入，先验证登录和通信。[模型配置](../packages/model-gateway/README.md)
- **可选 New API**　裸机部署可单独运行 New API 并绑定回环 `127.0.0.1:4392`，在 `/etc/fioly/fioly.env` 中设置 `MODEL_GATEWAY=new-api`、`NEW_API_URL=http://127.0.0.1:4392` 与下方令牌；Docker 部署则设置 `MODEL_GATEWAY=new-api` 并重跑 `bash deploy/vivian.sh install`，默认通过内网 `http://new-api:3000` 访问（可通过 `ssh -L 13000:内网IP:3000 部署账号@主机` 访问 `/setup` 完成初始化）。[网关配置与余额核对](../packages/new-api/README.md)
- **文件**　`FILE_STORAGE=local` 将本地文件与数据库放在数据目录（裸机 `/var/lib/fioly`，Docker `/data` 卷）。接入私有对象存储时改为 `FILE_STORAGE=s3`，填写 `S3_ENDPOINT`、`S3_BUCKET`、`S3_REGION`、`S3_ACCESS_KEY_ID`、`S3_SECRET_ACCESS_KEY`。对象存储由部署方单独启用版本与备份，迁移或回退时应同步恢复对应对象版本。

### 在 Fioly 中配置 New API

网关完成初始化后，给 Fioly 的 `NEW_API_ADMIN_TOKEN` 授予 `user:read` 与 `user:write`，用于账号和额度。`NEW_API_CHANNEL_TOKEN` 管理渠道，授予 `channel:read`、`channel:write`、`channel:sensitive_write`、`channel:operate`。要在 Fioly 内配置按次价格，另给 `NEW_API_PRICING_TOKEN` 授予 `option:read`、`option:write`。保留读取密钥原文的权限给网关所有者。仅在实例环境文件中保存这些令牌。

需要独立控制台地址时，给 New API 配置回环映射 `127.0.0.1:4392:3000`，通过 HTTPS 反代或 Cloudflare Tunnel 将独立域名转发到该端口。完成管理员初始化，关闭公开注册并确认匿名访问渠道列表返回 401 后再发布。`NEW_API_CONSOLE_URL` 填入对外 HTTPS 地址，应用通过本机回环或私网 `NEW_API_URL` 通信。

1. 打开「管理面板 → 模型账户 → New API → 新增渠道」。填写渠道名称、协议、上游根地址和密钥，读取上游模型并勾选，或者手填模型 ID。核对后确认保存。更换地址或协议时需重新输入密钥。多密钥、特殊分组和其他协议使用「打开控制台」配置。
2. 保存后立即同步。在 New API 独立控制台修改渠道时，后台默认每分钟刷新。管理员可选择「立即同步」、暂停自动同步或修改默认模型。首次启用渠道管理时默认开启自动同步，`NEW_API_AUTO_SYNC=0` 可调整初值。设置和最后一次成功目录保存在实例数据库中。
3. 在下方给个人、社群公共助手或运营助手配置模型及月预算。先给缺价模型定价，再按美元设置额度。按次价格由网关同步，既有 Token 限制仍可用。同步失败时保留上次成功的目录，在网关恢复后可重试。
4. 在「我的 → 会员与方案」为免费、VIP 和 VIP Pro 选择模型及每日额度，检查是否也要应用到以前注册的会员，再统一保存。每日额度按北京时间零点重置，原有月度上限按 UTC 自然月计算。手工配置过的个人模型清单仍是授权上限。New API 的按日补额需要网关价格，首次获准调用时会自动开通账号、设置模型并补齐余额。
5. 在「邀请会员」选择开放注册或仅凭邀请码，默认仅凭邀请码。申请人从「我的 → 会员中心」提交申请，管理员核对后指定期限。方案价格以美元计，展示周期为 30 天。费用由运营方自行收取，确认申请会立即变更权益。

### 私有连接和旧版部署

1. 在支持密钥登录的 Windows 管理机上，从仓库根目录执行 `.\deploy\new-api.ps1 -Server your-ssh-alias`。脚本在 SSH 主机上定位默认 Docker 实例的网关容器，建立只监听本机的端口转发。打开 `http://127.0.0.1:13000/console/channel`。关闭隧道时使用脚本打印的进程号，容器重建后可重新连接。
2. 在 New API 添加上游渠道，选择 `default` 分组，填写供应商、接口地址和密钥，启用聊天模型并设置计费倍率。先在渠道管理中测试连接。
3. 服务器进入部署目录执行 `bash deploy/vivian.sh sync-models`。若部署路径为 `~/vivian-server`，也可在 Windows 运行 `.\deploy\new-api.ps1 -Server your-ssh-alias -SyncModels`。可用 `-DefaultModel 模型ID` 选择默认模型。
4. 打开 Fioly 的「管理面板 → 模型账户」，给需要使用的个人、社群公共助手、运营助手选择模型并确认分配 Quota 和每月 Token 限额。检查新请求的用量和余额。

旧版 `sync-models` 读取内置网关的定价目录，目录改变时短暂重建应用容器。启用面板后以面板的同步快照和默认模型为准。模型上下文窗口、推理参数等仍可在[手动模型目录](../packages/model-gateway/README.md)中设置。

---

## 构建和发行

服务端可以单独发版。给通过演练的提交创建与根版本对应的 `server-vX.Y.Z` 标签，推送到主仓库后只运行服务端工作流；推送 `vX.Y.Z` 则同时触发客户端与服务端发行。若需要改动代码，使用递增版本号。

[Fioly server image](../.github/workflows/server-release.yml) 并行构建并演练两类 Linux amd64 产物，版本沿用[根版本校验](../scripts/release/version.mjs)：

1. **裸机静态 musl 发行包（`native-build` → `publish-native`）**：使用 `musl-tools` + `x86_64-unknown-linux-musl` 编译静态 `value-brand-control`，连同预压缩 Web SPA、`pi-worker.min.mjs`、`package.json`、`products/{vivian,blank}.json` 与 `fioly.sh` 打包为 `fioly-server-vX.Y.Z-linux-amd64.tar.gz` 与 `.sha256`，并通过 `bash deploy/test-native.sh` 完成离线演练（静态链接校验、SHA-256 防篡改、零 Node 初始化、`/fioly-sandbox.html` S2 CSP、在线 WAL 备份完整性校验、升级、破坏性候选包自动回滚与显式回滚）。标签推送时自动发布到对应 GitHub Release（附带压缩包、`.sha256` 与 `fioly.sh`）。
2. **Docker 精简镜像（`build` → `publish`）**：基于 `debian:bookworm-slim` 构建仅保留 `/usr/local/bin/node`、静态 Web 资源、`/app/deploy/` 与 `value-brand-control` 的精简运行时镜像，通过 `bash deploy/test.sh` 全量演练。标签推送时自动发布 `vX.Y.Z` 与 `stable` 到 GHCR（保留较新通道保护）。

在 Linux 主机本地复验裸机包或 Docker 镜像：

~~~bash
# 裸机 musl 压缩包离线演练
bash deploy/test-native.sh fioly-server-v0.9.0-linux-amd64.tar.gz

# Docker 镜像与 Compose 全流程演练
docker build --platform linux/amd64 -t vivian:candidate .
bash deploy/test.sh vivian:candidate
~~~

Docker 兼容演练需要本地 Centrifugo 镜像、上一版仓库的 `deploy/` 目录和对应的本地应用镜像：

~~~bash
bash deploy/test.sh vivian:candidate /path/to/previous/deploy vivian:previous
~~~
