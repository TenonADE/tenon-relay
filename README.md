# tenon-relay

可自建的转发服务。手机与电脑直连不通时，两边都连到 relay，由它原样转发端到端加密的数据。没有账号。管理模式只在本机 SQLite 保存密钥摘要、登记电脑的路由摘要和聚合统计。一个进程，转发服务默认只监听本机，由反向代理提供 `wss://`。

同一个进程还在 UDP 3478 提供 STUN，手机和电脑打洞前用它查询自己的公网地址。不提供 TURN。

接入方式、消息格式和关闭码见 [docs/protocol.md](docs/protocol.md)。

## relay 能看到什么

| 能看到 | 看不到 |
| --- | --- |
| 两端的 IP、连接时间、消息大小和频率 | 会话内容、命令、文件、审批 |
| 路由 ID，即哪些连接属于同一台电脑 | 设备名、设备 ID、设备公钥 |
| 访问令牌和路由密钥（登记时用来校验，只在内存里） | 两端的私钥和配对秘密 |

控制了 relay 的人可以断开连接、统计流量，但读不到内容，也冒充不了已配对的设备。日志只记事件、关闭码、被拒绝或限速的 IP 和路由 ID 的前几位。STUN 的日志不记来源地址。relay 自己的主机名和公网地址也不写进日志。

## 一套服务，多个密钥

官方和自建使用同一程序。各电脑独立选择中继域名，默认使用 WSS 443。手机与桌面端首次配对可以并行准备直连和中继，按就绪顺序逐一握手。配对后重连时，已知地址和 `/client` 同时拨，先连上的先用，打洞成功后换到直连。基础中继传输对话文字与工具摘要，不传附件或终端。完整中继可自动领取，也可在被连接电脑粘贴该实例签发的接入凭据或密钥。

### 登录管理后台

按下方示例部署后，在浏览器打开中继域名，例如 `https://relay.example.com`，会自动进入同域的 `/admin/` 登录页。把管理员密钥填入“管理员令牌”。一行部署的用户可以在服务器私有终端运行 `tenon-relay admin` 查看地址和密钥。官方入口是 `https://relay.tenon.fans/admin`。页面和管理接口都在 `/admin/` 下。完整中继密钥不能登录。退出或刷新后需要重新输入，浏览器不持久化凭据。

管理模式升级后默认开放此入口。如需仅限本机，在升级前设置 `TENON_RELAY_PUBLIC_ADMIN=0` 并重建容器。本机入口始终监听回环地址，不要单独反代此端口。需要远程访问本机入口时，运行 `ssh -N -L 8790:127.0.0.1:8790 user@relay.example.com`，打开 `http://127.0.0.1:8790/`。

公网入口要求 `TENON_RELAY_TRUST_PROXY=1`。只允许可信代理连接中继端口，代理必须终止 TLS、覆盖 `X-Forwarded-Proto` 为真实协议并传递客户端 IP。Caddy 默认满足要求，已有 Nginx 配置请补上 `proxy_set_header X-Forwarded-Proto $scheme;`。未确认 HTTPS 时入口返回 403。同一 IP 连续失败 5 次后暂停登录 1 分钟，正确登录或 1 分钟无失败会清零。此限制不影响中继连接和本机入口。

### 管理密钥

1. 填名称签发新密钥。32 字符随机值只显示一次，复制后通过可信渠道单独发给使用者。完整密钥不能登录后台，也不能代替配对。
2. 多人共用一把会共享统计、额度和停用状态。按人签发则可各自管理。高级设置可指定 UTC 自然月额度和到期时间，留空即不限。每个方向每段出站密文计一次，配对信令和直连免计。额度不足一帧时整帧不转发、不扣量，结束该档业务连接，重新连接走普通策略。提额或新周期恢复资格，保留配对。
3. 停用会关闭这把密钥的完整通道；恢复后重新验证。换发让原值立即失效，原有统计与本期用量不清零。后台展示密钥数、去重登记电脑、在线数、当前连接、速率、累计及本月流量和今日建连失败。匿名用量单独计算，服务器不能读取正文，普通档的功能限制由 daemon 执行，站点须另外设出口保护。
4. SQLite 文件和同目录的 WAL 是持久数据。部署只运行单个服务进程，保留数据库目录和管理员凭据。没有部署要求的情况下不要直接更改既有 relay.env。

### 自动签发

新安装和已有数据库升级时默认关闭。需要开放内测时，在管理后台打开“自动签发”，可设置每把新密钥的月额度。设置随 SQLite 持久保存。没有密钥且允许自动领取的电脑接入时按路由身份领取，默认长期有效。关闭开关只停止签发，已领用的继续有效。启用仅基础中继的电脑不申请。

已领取的电脑不会因密钥停用、换发、过期、额度耗尽或重连而获发另一把。换机前在本机备份密钥，导入同一份备份会共享额度和停用状态。自动签发只控制中继档位，电脑访问权仍由配对邀请授予。重建本机身份可产生新路由，开放领取前应设置独立出口预算及代理限速。

## 兼容仅辅助直连

新管理模式同时接受旧版辅助直连。仅提供旧版信令时可以继续使用独立模式。

开启 `TENON_RELAY_ASSIST_ONLY=1` 后，服务默认绑定 `127.0.0.1`，无需配置访问令牌，只转发 `/assist/host` 与 `/assist/client` 的 WebSocket 握手和加密信令，并禁用普通 `/host`、`/client` 与 `/data` 路径。

```dotenv
TENON_RELAY_ASSIST_ONLY=1
TENON_RELAY_PORT=8788
# 同机已有公网 UDP 3478 STUN 服务时可关闭内置端口直接复用
# TENON_RELAY_STUN_PORT=off
# 需绕开 CDN 或 DNS 假地址时填写公网 IPv4
# TENON_RELAY_PUBLIC_ADDRESS=203.0.113.10
```

反向代理负责终结 TLS，将公网域名的 `/assist/host` 与 `/assist/client` 路径转发到本机 `127.0.0.1` 的 `8788` 端口，并保留 WebSocket 升级头。辅助直连还需要公网 UDP 3478 的 STUN 服务，不提供 TURN 流量转发。

## 部署

需要一个域名和一台服务器。首次部署时生成独立管理员凭据。以下命令只适用于没有 relay.env 的目录。

```sh
(set -C; umask 077; sed "s/^TENON_RELAY_ADMIN_TOKEN=$/&$(openssl rand -hex 32)/" deploy/relay.env.example > relay.env)
```

在 Linux 服务器上用 Docker Compose 运行，配置见 [compose.yaml](deploy/compose.yaml)：

```sh
docker compose -f deploy/compose.yaml up -d --build
```

不用 Compose 时，等价的命令是：

```sh
docker build -t tenon-relay .
docker run -d --name tenon-relay --restart unless-stopped --network host \
  --env-file relay.env -v tenon-relay-data:/app/data -e TENON_RELAY_HOST=127.0.0.1 tenon-relay
```

或者直接用 Node.js 24 和 pnpm 运行。`@tenonade/protocol` 只有测试用到，单独检出本仓库也能构建：

```sh
pnpm install --frozen-lockfile && pnpm build
TENON_RELAY_DATABASE=./data/relay.sqlite node --env-file=relay.env dist/main.js
```

再配置反向代理，示例见 [Caddyfile](deploy/Caddyfile) 和 [nginx.conf](deploy/nginx.conf)。最后检查：

```sh
curl https://relay.example.com/healthz   # 返回 ok
```

镜像默认监听 `0.0.0.0`，使用主机网络时要像上面那样改为 `127.0.0.1`，不要绕过反向代理直接暴露 8787。反向代理若开启访问日志，不要记录 `Authorization` 请求头。

### STUN

反向代理只转发 TCP，不转发 UDP，STUN 由手机和电脑直接访问：

1. 在系统防火墙和云服务商的安全组里放行 UDP 3478 入站，例如 `sudo ufw allow 3478/udp`。
2. 让 relay 知道自己的公网 IPv4，见下文。域名直接解析到这台服务器时不用配置。
3. 服务器有多个公网 IP 时，把 `TENON_RELAY_STUN_HOST` 设为域名解析到的那个（填了 `TENON_RELAY_PUBLIC_ADDRESS` 时与它相同），否则回包可能从另一个 IP 发出，被客户端丢弃。
4. 3478 已被同一台服务器上的 coturn 占用时，把 `TENON_RELAY_STUN_PORT` 设为 `off`，由 coturn 回答查询。它默认就提供 STUN，用下面的命令确认即可。

管理模式与独立辅助直连模式不解析访客指定的 `Host`。客户端默认用中继域名查询 STUN。配置 `TENON_RELAY_PUBLIC_ADDRESS` 后服务会在登记时下发这个 IPv4，即使电脑开着 Fake-IP 代理也能使用它。只有旧版单令牌模式会尝试自动解析登记请求的 `Host`。

| 部署方式 | 要做什么 |
| --- | --- |
| Caddy，或按示例传了 `Host` 的 nginx | 不用配置 |
| 直接用公网 IP 访问 | 不用配置 |
| 反向代理没有传 `Host` | 补上 `Host`，或填 `TENON_RELAY_PUBLIC_ADDRESS` |
| 经过 CDN | 必须把 `TENON_RELAY_PUBLIC_ADDRESS` 填成服务器自己的公网 IPv4。否则得到的是 CDN 的地址，UDP 到不了服务器 |
| 家里的服务器加端口转发 | 路由器要同时转发 UDP 3478。域名在家里解析成内网地址时，填路由器的公网 IPv4 |
| Docker | 与以上相同，容器里解析不对时填 `TENON_RELAY_PUBLIC_ADDRESS` |

得不到公网地址时，手机和电脑改用域名查询，其他功能不受影响。填写的地址原样使用，公网 IP 变化后要跟着改；自动得到的地址在电脑下次登记时更新。

STUN 返回的是它看到的来源地址，所以 Docker 要用主机网络。端口映射（`-p 3478:3478/udp`）时来源不一定真实：

| 环境 | 来源地址 |
| --- | --- |
| Linux，主机网络或不用 Docker | 真实 |
| Linux，默认桥接网络加端口映射 | 外部 IPv4 通常真实；容器没有 IPv6 时，IPv6 请求经 `docker-proxy` 转发，变成网桥地址 |
| Docker Desktop、rootless Docker、Swarm 入口网络 | 通常是内部网关的地址，不能用 |

只能用端口映射时，转发端口只发布到本机，STUN 只发布到 IPv4，并去掉 `--network host` 和 `-e TENON_RELAY_HOST=127.0.0.1`：

```sh
docker run -d --name tenon-relay --restart unless-stopped --env-file relay.env \
  -v tenon-relay-data:/app/data -p 127.0.0.1:8787:8787 -p 0.0.0.0:3478:3478/udp tenon-relay
```

部署后，从服务器以外的网络用 coturn 自带的工具检查，返回的地址应与 `curl -4 https://ifconfig.me` 相同。经过 CDN 时，把域名换成服务器的公网 IPv4：

```sh
turnutils_stunclient relay.example.com
```

STUN 不认证，任何人都能查询自己的地址。响应最多比请求多 24 字节，不带多余内容。格式不对的包直接丢弃。每个来源（IPv4 地址或 IPv6 /64 网段）每分钟最多回应 120 次，同时最多记录 1 万个来源，超过后本分钟内不再回应。STUN 不可用时只影响打洞，转发照常。

## 配置

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `TENON_RELAY_DATABASE` | 未开启 | 管理模式的数据库文件。Docker 示例为 /app/data/relay.sqlite，使用持久卷 |
| `TENON_RELAY_ADMIN_TOKEN` | 无 | 开启管理模式时必需，至少 32 字符，与中继密钥分开 |
| `TENON_RELAY_ADMIN_PORT` | 8790 | 额外的本机管理端口，仅监听 127.0.0.1 |
| `TENON_RELAY_PUBLIC_ADMIN` | `1` | 管理模式下通过 HTTPS 提供 /admin，设为 0 同时关闭公网入口和首页跳转 |
| `TENON_RELAY_PUBLIC_MONTHLY_BYTES` | 不限 | 普通通道全站每月出站字节上限。示例配置为 100 GiB，按预算调整 |
| `TENON_RELAY_AUTO_MONTHLY_BYTES` | 不限 | 自动签发密钥共享的 UTC 自然月出站上限。示例为 100 GiB。用尽回到基础中继，不影响手动签发的密钥 |
| `TENON_RELAY_PUBLIC_BYTES_PER_SECOND` | 262144 | 基础中继每个路由的持续速率。允许突发一帧或两秒流量，随后暂停读取直到额度恢复 |
| `TENON_RELAY_ACCESS_TOKEN` | 兼容旧部署 | 原单密钥模式，不与管理模式共用。原有配置和 32 字符以上令牌继续有效 |
| `TENON_RELAY_HOST` | `127.0.0.1` | 监听地址，镜像里是 `0.0.0.0` |
| `TENON_RELAY_PORT` | `8787` | 监听端口，`0` 为随机端口 |
| `TENON_RELAY_TRUST_PROXY` | `0` | 设为 `1` 时，取 `X-Forwarded-For` 的最后一项作为客户端 IP |
| `TENON_RELAY_CONNECTIONS_PER_ROUTE` | `16` | 每台电脑同时接入的客户端连接数，含等待接通的 |
| `TENON_RELAY_CONNECTS_PER_MINUTE` | `120` | 每个 IP 每分钟的建连次数，超过时回应 HTTP 429 |
| `TENON_RELAY_MAX_CONNECTIONS` | `1000` | 整个进程的连接总数上限，达到后直接拒绝新连接 |
| `TENON_RELAY_STUN_PORT` | `3478` | STUN 的 UDP 端口，`off` 为关闭，`0` 为随机端口。手机和电脑固定使用 3478，改掉后要由防火墙或路由器把 3478 转过来 |
| `TENON_RELAY_STUN_HOST` | `::` | STUN 的监听 IP，`::` 同时接收 IPv4 和 IPv6。系统停用了 IPv6 时改为 `0.0.0.0` |
| `TENON_RELAY_PUBLIC_ADDRESS` | 未指定 | 提供给电脑的 STUN 公网 IPv4。使用 CDN 或 Fake-IP 时请显式填写 |

端口被占用时拒绝启动，并在错误里写明是哪个端口。

只有一层反向代理时才设 `TENON_RELAY_TRUST_PROXY=1`。没有反向代理时开启，客户端可以伪造 IP。有反向代理却不开启，所有人会共用一份建连次数。

总数包括每台电脑的一条控制连接、每个手机连接对应的两条（手机和电脑各一条），也包括健康检查，所以达到上限时健康检查会失败。

每个客户端连接最多占用几 MiB 内存。对端接收变慢时，relay 会停止读取，不会无限堆积，持续 60 秒没有恢复就断开两端。

## 升级

升级前确认管理实例已挂载持久卷，保留数据库目录、同目录的 WAL 和管理员凭据。要备份时请停服复制整个数据目录或使用 SQLite 在线备份。新容器必须继续挂载原来的卷。命令示例仅用于相同部署方式的升级。

```sh
git pull && docker compose -f deploy/compose.yaml up -d --build
```

不用 Compose 时，重新构建镜像，`docker rm -f tenon-relay` 后再执行上面的 `docker run`。重启会断开所有连接，由电脑和手机自行重连。`docker stop` 发送 `SIGTERM`，relay 通知各连接后退出，最多等 3 秒。

## 旧版单密钥部署更换令牌

1. 生成新令牌，改掉 `relay.env` 里的 `TENON_RELAY_ACCESS_TOKEN`。
2. 重建容器或重启进程。旧令牌立即失效，已有连接全部断开。
3. 在每台电脑的 Tenon 里填入新令牌。手机不用改，它不使用访问令牌。

## 一行部署

为全新的 Linux 服务器准备一个直接解析到本机的公网域名、Docker Compose v2、curl、openssl 和 tar。放行 TCP 80、443 及 UDP 3478。已有中继、反向代理或端口被占用时，按上文手动部署，保留原来的数据库卷。

```sh
curl -q -fsSL --proto '=https' https://raw.githubusercontent.com/TenonADE/tenon-relay/main/deploy/install.sh | sh -s -- relay.example.com
```

将示例域名替换为自己的域名。本地检出也可执行 `sh deploy/install.sh relay.example.com`。脚本使用当前用户的 `~/.local/share/tenon-relay`，可用 `TENON_RELAY_DIR` 指定全新的绝对路径。首次安装生成权限为 0600 的 `relay.env`，用独立持久卷保留 SQLite 和 Caddy 证书。中继与管理端口只绑定回环地址，Caddy 自动申请证书。重跑沿用这个目录里的源码和配置。域名、目录或权限不匹配时停止。

第一次通过 HTTPS 健康检查后，安装器会在交互终端分开显示管理信息和电脑接入凭据。不要把整个安装结果发给别人。重新执行安装脚本或将输出重定向到文件、管道时，安装器只显示地址和命令，不输出密钥或接入凭据。

- **管理中继** 在服务器上用部署用户执行 `tenon-relay admin`，查看后台地址和管理员密钥。命令只读本机权限为 0600 的配置文件，不签发新密钥。关闭公网管理时显示本机地址，可通过上文的 SSH 隧道访问。
- **连接电脑** 把 `tenon-relay:claim:` 开头的那一行粘贴到被连接电脑的中继设置，或用 `tenon relay enable --stdin` 输入。10 分钟内可领取一次，不能用于登录后台。自动签发默认关闭，首次接入无需开放它。

凭据过期、增加电脑或安装时输出被重定向，在服务器的私有终端执行 `tenon-relay invite`。命令入口默认在 `~/.local/bin/tenon-relay`，不会覆盖已有文件。若不在 PATH 中，使用安装器打印的完整路径。既有 Docker 部署也可在 `relay.env` 另设 `TENON_RELAY_DOMAIN=relay.example.com`、更新服务后在服务器私有终端运行 `docker exec tenon-relay node dist/invite.js`。管理端口始终须保留在本机。

## 开发

将 `tenon-protocol` 检出到同级的 `protocol/` 并先构建，测试用它的 Noise 实现。

```sh
pnpm install
pnpm lint && pnpm typecheck && pnpm test && pnpm build
```

启动一个测试用 relay，端口见输出的 `listening` 和 `stun listening` 两行。同一台机器上跑多个时，STUN 要用随机端口或关闭，否则会抢占 3478：

```sh
TENON_RELAY_ACCESS_TOKEN=$(printf 'test%.0s' {1..8}) TENON_RELAY_PORT=0 TENON_RELAY_STUN_PORT=0 pnpm start
```

路由密钥的校验移植自 Paseo，见 [NOTICE](NOTICE)。
