# relay 协议 v1

主机是被连接电脑的 daemon，接入方可以是手机、平板、桌面或另一台电脑的 daemon。每台主机独立登记。下图描述已知地址和 WebRTC 打洞均失败后的加密转发。通道内使用 `tenon-protocol` 的 `docs/connection.md` 定义的 Noise 握手和加密帧。

```mermaid
sequenceDiagram
    participant P as 手机
    participant R as relay
    participant D as daemon
    D->>R: /host（令牌、路由密钥、routeId）
    R-->>D: registered
    R-->>D: publicAddress（得到公网 IPv4 时）
    P->>R: /client（routeId）
    R-->>D: incoming（connectionId）
    D->>R: /data（connectionId）
    R-->>P: 完成 WebSocket 升级
    R-->>D: 完成 WebSocket 升级
    P->>D: Noise 首包，此后原样转发
```

## 连接入口

地址是用户填写的 `wss://<域名>` 加下表路径。路径和查询参数里不放任何 ID、令牌或密钥。

| 路径 | 谁来连 | `Sec-WebSocket-Protocol` | 其他请求头 |
| --- | --- | --- | --- |
| `/host` | daemon，常驻一条控制连接 | `tenon-relay.v1, <routeId>` | `Authorization`，见下文 |
| `/data` | daemon，每个客户端一条 | `tenon-relay.v1, <connectionId>` | 无 |
| `/signal` | 接入方，仅管理模式，设备握手和打洞信令 | `tenon-relay.v1, <routeId>` | 无 |
| `/client` | 接入方，直连失败后的业务中转 | `tenon-relay.v1, <routeId>` | 无 |

子协议列表必须恰好按这个顺序给出两项，第一项是协议版本，第二项是 ID。relay 选中 `tenon-relay.v1` 作为回应。浏览器不能自定义请求头，但能传子协议，所以各端写法一致：

```ts
new WebSocket(`${relay}/client`, ["tenon-relay.v1", routeId]);
```

```dart
WebSocketChannel.connect(Uri.parse('$relay/client'), protocols: ['tenon-relay.v1', routeId]);
```

## 路由

- 路由密钥是 32 字节随机数，写成 43 个字符、无填充的 base64url。由 daemon 生成并长期保存，只发给 relay，不给手机。
- `routeId` 是 `rt-` 加 `SHA-256(UTF-8("tenon-relay-route/1") || 密钥的 32 个原始字节)` 的小写 base32（RFC 4648 字母表，无填充），共 55 个字符。没有密钥就登记不了对应的路由。
- `routeId` 随配对信息交给手机。知道它的人能向主机发起连接、占用连接名额，但通不过 Noise 握手。

样本：

| 项 | 值 |
| --- | --- |
| 密钥 | `AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8`（字节 `00`–`1f`） |
| `routeId` | `rt-botitheiydra4nmbie6j2ao3hutvqcanqyics3kivqxe6by7k4eq` |

## 主机

1. 连接 `/host`。管理模式另需 `X-Tenon-Relay-Service: 1`，普通中转令牌留空。认证头参数顺序、空格和引号须符合下列格式。

   ```text
   Authorization: Tenon-Relay token="<relay 访问令牌>", secret="<路由密钥>"
   ```

2. 收到 `{"type":"registered"}` 才算登记成功。WebSocket 打开不代表登记成功，被拒绝时也会先打开，再收到关闭码。
3. 每收到一条 `{"type":"incoming","connectionId":"<43 个字符>"}`，立即用该 ID 连接 `/data`。ID 只能用一次，从手机到达起 10 秒内有效，手机断开时提前失效。
4. 可能收到一条 `{"type":"publicAddress","address":"<IPv4>"}`，这是 relay 的公网 IPv4，用于 [STUN](#stun)。它总在 `registered` 之后，与 `incoming` 的先后不定。relay 得不到地址时不发，主机不要等它。
5. `/data` 打开后就是到手机的通道，在 `open` 回调里同步交给处理局域网连接的 `accept()`。relay 不在上面发送自己的消息。手机的首包可能紧跟着到达，晚挂监听会丢消息。

控制连接上的消息是 JSON 文本，只由 relay 发给主机。主机忽略不认识的 `type`，自己不发消息。

relay 每 30 秒在控制连接上发一次 WebSocket ping，到下一次 ping 时还没收到 pong 就断开。常见的 WebSocket 库会自动回 pong。主机超过 75 秒没收到 ping，应视为断线并重连。

同一路由有新的合法控制连接时，旧连接收到 `4409`。控制连接断开或被取代，不影响已接通的数据连接。

## 客户端

1. 连接 `/client`。主机接通之前，relay 不回应升级请求，连接一直处于“正在连接”，最长约 10 秒。客户端自己的连接超时应大于 10 秒，否则读不到 `4408`。
2. 连接打开后立即发 Noise 首包。被拒绝时连接也会先打开，再收到关闭码，所以完成 Noise 握手才算连上。

## 转发

- 每条二进制消息原样转发，保持边界和顺序。单条最多 1,050,112 字节，即 1 MiB 帧加密后的长度。
- 发文本消息的一端收到 `1003`，超长消息的一端收到 `1009`。
- 任一端断开时，relay 先发完已收到的消息，再用 `4411` 关闭另一端，不转达原来的关闭码。
- 接收端变慢时，relay 停止读取发送端。发送端要按自己的 `bufferedAmount` 控制发送量。
- 停止读取连续满 60 秒时，relay 直接断开两端，不发关闭码（两端看到 `1006`）。积压降到 256 KiB 以下就恢复读取并重新计时，所以接收端的速度要能在 60 秒内收完一条最大的消息，约 18 KB/s。手机 App 被系统挂起而 TCP 仍在时，会因此断开，回到前台后重连。
- ping 和 pong 只在一端与 relay 之间有效，不会转发，不能用来判断对端是否在线。relay 不在数据连接上发 ping，断网的一端靠 TCP keepalive 发现，可能要几分钟。需要更快发现时，在加密通道内自行探测。

## 关闭码

| 码 | 收到的一方 | 含义 | 建议处理 |
| --- | --- | --- | --- |
| 1001 | 所有 | relay 正在关闭 | 退避后重连 |
| 1003 | 手机、数据连接 | 发了文本消息 | 实现有误，不重试 |
| 1009 | 手机、数据连接 | 消息超长 | 实现有误，不重试 |
| 4401 | 控制连接 | 访问令牌缺失或错误 | 停止重连，提示用户检查令牌 |
| 4403 | 控制连接 | 路由密钥与 `routeId` 不符 | 停止重连 |
| 4404 | 手机 | 主机不在线 | 退避后重连 |
| 4406 | 所有 | 不支持的协议版本 | 停止重连，提示升级 |
| 4408 | 手机 | 主机 10 秒内没有接通 | 退避后重连 |
| 4409 | 控制连接 | 被同一路由的新控制连接取代 | 停止自动重连，否则两个进程会互相挤掉 |
| 4410 | 数据连接 | 连接 ID 不存在、已过期或已用过 | 丢弃该 ID |
| 4411 | 手机、数据连接 | 对端已断开 | 手机可重连，主机等下一次通知 |
| 4430 | 手机 | 该路由的连接数已满 | 退避后重连 |

其他情况（如 `1006`）按网络断开处理，退避后重连。

## 升级前的拒绝

下面两种情况不完成 WebSocket 升级，因此没有关闭码。浏览器只能看到连接失败（`1006`），各端都应把它当作网络断开，逐次拉长重连间隔。

- 同一 IP 建连过于频繁时，回应 HTTP `429` 并关闭连接，至少等 1 分钟再试。连接 ID 有效的 `/data` 不计入频率。
- relay 的总连接数已满时，直接关闭 TCP 连接。经过反向代理时，通常表现为 HTTP `502`。

## STUN

relay 进程同时在 UDP 上提供 STUN（RFC 5389），供 WebRTC 收集服务器反射地址。端口固定为 3478，是约定值，不随 `wss://` 的端口变化，也不在协议里下发。地址可以用 relay 主机名，也可以用控制连接上收到的 `publicAddress`。后者不受代理软件 Fake-IP 的影响，两端如何选用见 `tenon-protocol` 的 `docs/connection.md`。

relay 按下面的顺序得到 `publicAddress`，每次登记时查一次：

1. 环境变量 `TENON_RELAY_PUBLIC_ADDRESS`，原样使用。
2. 登记请求的 `Host` 头去掉端口。是 IPv4 就直接用，是域名就用系统解析取 IPv4。结果不是公网地址时不用，包括私有、环回、链路本地、`100.64.0.0/10`、`198.18.0.0/15`、组播和保留网段。

- 只处理不带认证的 Binding 请求，回应 `XOR-MAPPED-ADDRESS`，支持 IPv4 和 IPv6。没有 TURN，也不支持 RFC 3489 的旧格式（没有 magic cookie）。
- 带有不认识的必须理解属性（如 `CHANGE-REQUEST`）时，按 RFC 回应 `420`。
- 其他包一律丢弃，不回应。带 `FINGERPRINT` 时会校验，不对也丢弃。
- 每个来源（IPv4 地址或 IPv6 /64 网段）每分钟最多回应 120 次，超过后不回应。
- relay 可以关闭 STUN，UDP 也可能被防火墙拦截。拿不到服务器反射地址时，继续用 relay 转发，不要当作连接失败。

## 版本

不兼容的改动使用新的子协议名，如 `tenon-relay.v2`。控制消息增加新的 `type` 或字段不算不兼容。

## 独立信令协议 tenon-assist.v1

管理实例和 `TENON_RELAY_ASSIST_ONLY=1` 接受以下两个入口。旧版单密钥实例拒绝这两个入口，专用实例拒绝所有数据中继入口。协议版本、配对专用的 `rt-…` 路由 ID 依次放在 WebSocket 子协议列表里。经 TLS 反代时保留子协议和认证头。IP 限速与全局并发上限沿用普通实例设置，待命主机最多使用连接上限的 75%（向上取整），每个 IP 的待命登记数上限取每分钟建连上限。只在可信反代后才启用 `TENON_RELAY_TRUST_PROXY=1`。

1. 电脑连接 `/assist/host`，发送 `Authorization: Tenon-Assist secret="<本配对的路由密钥>"`。服务用现有路由算法验证归属，向电脑回一条 `{"type":"registered"}`。已指定公网 IPv4 时附 `stunAddress`。空闲时通过 ping/pong 续期。不会从公共请求的 Host 解析地址。
2. 手机连接 `/assist/client`。每条登记只匹配一次，其余并发请求被拒绝。开始交换后最多等待 15 秒。
3. 双方轮流发送四条二进制消息，依次为已配对 IK 首包和应答、加密的 offer 和 answer。前两条各限 4 KiB，后两条各限 32 KiB。首包必须以 `01 00` 开头。服务检查顺序、大小和时间，两端检查配对身份及加密帧内的消息类型。
4. 第四条发送完毕立即关闭，电脑再次登记。连接建立后业务数据只走 WebRTC DataChannel。STUN 沿用 UDP 3478，不提供 TURN。

## 多密钥服务

由 X-Tenon-Relay-Service: 1 的主机声明支持分档。控制消息的类型取自 protocol/schema/v1/relay.schema.json。运行 protocol 的 pnpm gen 后将 ts/src/generated/relay.ts 同步到本仓 src/generated/relay.ts，测试核对两份一致。镜像无需依赖协议仓。

主机 token 留空表示普通登记。校验路由归属后，registered 可以含 tier、keyStatus、remainingBytes 和 renewsAt；额度、状态改变会再次通知。incoming.channel 为 signal、ordinary 或 full。主机只接受本机已请求完整且服务端确认的完整档位，普通档不能凭客户端自报升级。到期、用尽、停用或换发时重建业务通道，不撤销设备配对。

/signal 的子协议和路由同 /client，通过新的 /data 连接完成一次协商。只允许设备握手及 OpenDirectChannel 一问一答，首帧可为 01 00 或 01 01，信令不计入中转。旧版 /assist 仍严格限制为 01 00。普通和完整中转均不提供 TURN。

### 领取完整中继密钥

管理模式下，主机在登记前可向同域 HTTPS `POST /enroll`，不跟随跳转。无代理时仅接受回环连接。令牌和路由秘密不得放在 URL、日志或客户端邀请里。授权头格式为

```http
Authorization: Tenon-Relay claim="<一次性领取码或空串>", secret="<43 字符路由密钥>"
```

空领取码需要管理员开启自动签发，非空时为部署者提供的 32 字符一次性码。路由由服务端根据密钥计算。领取成功返回 200、`Cache-Control: no-store` 和纯文本 32 字符密钥。首次成功登记前，仅同一路由可在有效期内重试丢失的响应。登记或停用、换发后不可再次领取。自动领取重试窗口为 10 分钟，部署凭据从签发起 10 分钟有效。无资格返回 403，格式错误 400，每 IP 每分钟超过 10 次返回 429。自动领取失败允许基础登记。

管理员用 Bearer 凭据和 JSON 请求 `POST /api/keys/auto-issue`，提交 `{"enabled":true,"monthly":null}`，monthly 为每把新密钥的 UTC 月额度字节数，null 表示不限。公网入口加 `/admin` 前缀。关闭不影响已有密钥。仅本机管理端接受 `POST /api/keys/invite`，正文 `{}` 返回 `{code,expires}`（毫秒时间戳），带 `{"bootstrap":true}` 仅首次初始化可用，重复请求返回 409。
