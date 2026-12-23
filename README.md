# tenon-relay

可自建的转发服务。手机与电脑直连不通时，两边都连到 relay，由它原样转发端到端加密的数据。没有账号，不存数据，不写库。一个进程，默认只监听本机，由反向代理提供 `wss://`。

接入方式、消息格式和关闭码见 [docs/protocol.md](docs/protocol.md)。

## relay 能看到什么

| 能看到 | 看不到 |
| --- | --- |
| 两端的 IP、连接时间、消息大小和频率 | 会话内容、命令、文件、审批 |
| 路由 ID，即哪些连接属于同一台电脑 | 设备名、设备 ID、设备公钥 |
| 访问令牌和路由密钥（登记时用来校验，只在内存里） | 两端的私钥和配对秘密 |

控制了 relay 的人可以断开连接、统计流量，但读不到内容，也冒充不了已配对的设备。日志只记事件、关闭码、被拒绝或限速的 IP 和路由 ID 的前几位。

## 部署

需要一个域名和一台服务器。先生成访问令牌，保存在只有自己能读的文件里：

```sh
(umask 077; echo "TENON_RELAY_ACCESS_TOKEN=$(openssl rand -hex 32)" > relay.env)
echo "TENON_RELAY_TRUST_PROXY=1" >> relay.env
```

用 Docker 运行：

```sh
docker build -t tenon-relay .
docker run -d --name tenon-relay --restart unless-stopped \
  --env-file relay.env -p 127.0.0.1:8787:8787 tenon-relay
```

或者直接用 Node.js 24 和 pnpm 运行。`@tenonade/protocol` 只有测试用到，单独检出本仓库也能构建：

```sh
pnpm install --frozen-lockfile && pnpm build
node --env-file=relay.env dist/main.js
```

再配置反向代理，示例见 [Caddyfile](deploy/Caddyfile) 和 [nginx.conf](deploy/nginx.conf)。最后检查：

```sh
curl https://relay.example.com/healthz   # 返回 ok
```

容器内监听 `0.0.0.0`，所以端口要像上面那样只发布到 `127.0.0.1`，不要绕过反向代理直接暴露。反向代理若开启访问日志，不要记录 `Authorization` 请求头。

## 配置

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `TENON_RELAY_ACCESS_TOKEN` | 无，必填 | 主机登记时出示，至少 32 个字符。缺少时拒绝启动 |
| `TENON_RELAY_HOST` | `127.0.0.1` | 监听地址，镜像里是 `0.0.0.0` |
| `TENON_RELAY_PORT` | `8787` | 监听端口，`0` 为随机端口 |
| `TENON_RELAY_TRUST_PROXY` | `0` | 设为 `1` 时，取 `X-Forwarded-For` 的最后一项作为客户端 IP |
| `TENON_RELAY_CONNECTIONS_PER_ROUTE` | `16` | 每台电脑同时接入的客户端连接数，含等待接通的 |
| `TENON_RELAY_CONNECTS_PER_MINUTE` | `120` | 每个 IP 每分钟的建连次数，超过时回应 HTTP 429 |
| `TENON_RELAY_MAX_CONNECTIONS` | `1000` | 整个进程的连接总数上限，达到后直接拒绝新连接 |

只有一层反向代理时才设 `TENON_RELAY_TRUST_PROXY=1`。没有反向代理时开启，客户端可以伪造 IP。有反向代理却不开启，所有人会共用一份建连次数。

总数包括每台电脑的一条控制连接、每个手机连接对应的两条（手机和电脑各一条），也包括健康检查，所以达到上限时健康检查会失败。

每个客户端连接最多占用几 MiB 内存。对端接收变慢时，relay 会停止读取，不会无限堆积，持续 60 秒没有恢复就断开两端。

## 升级

拉取新版本，重新构建，再替换进程。数据都在内存里，不需要备份或迁移：

```sh
git pull && docker build -t tenon-relay .
docker rm -f tenon-relay   # 再执行上面的 docker run
```

重启会断开所有连接，由电脑和手机自行重连。`docker stop` 发送 `SIGTERM`，relay 通知各连接后退出，最多等 3 秒。

## 更换令牌

1. 生成新令牌，改掉 `relay.env` 里的 `TENON_RELAY_ACCESS_TOKEN`。
2. 重建容器或重启进程。旧令牌立即失效，已有连接全部断开。
3. 在每台电脑的 Tenon 里填入新令牌。手机不用改，它不使用访问令牌。

## 开发

将 `tenon-protocol` 检出到同级的 `protocol/` 并先构建，测试用它的 Noise 实现。

```sh
pnpm install
pnpm lint && pnpm typecheck && pnpm test && pnpm build
```

启动一个测试用 relay，端口见输出的 `listening` 一行：

```sh
TENON_RELAY_ACCESS_TOKEN=$(printf 'test%.0s' {1..8}) TENON_RELAY_PORT=0 pnpm start
```

路由密钥的校验移植自 Paseo，见 [NOTICE](NOTICE)。
