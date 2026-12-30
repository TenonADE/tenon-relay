import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { ASSIST_PROTOCOL, MAX_SIGNAL_BYTES, signal, unexpected } from "./assist.js";
import { CloseCode, MAX_MESSAGE_BYTES, PROTOCOL, type ControlMessage } from "./protocol.js";
import { resolvePublicAddress } from "./public-address.js";
import { managedService, type ManagedHost, type ServiceOptions } from "./service.js";
import { digest } from "./ledger.js";
import { deriveRouteId } from "./route-auth.js";

export interface RelayOptions {
  accessToken: string;
  service?: ServiceOptions;
  /** 独立的官方信令实例，完全关闭数据转发入口。 */
  assistOnly?: boolean;
  host: string;
  port: number;
  /** 从 X-Forwarded-For 的最后一项取客户端 IP，只能在反向代理后面开启。 */
  trustProxy: boolean;
  connectionsPerRoute: number;
  connectsPerMinute: number;
  /** 整个进程的 TCP 连接上限，含控制连接、等待中的连接和健康检查。 */
  maxConnections: number;
  /** 告诉主机的公网 IPv4，原样使用。省略时从登记请求的 Host 得到。 */
  publicAddress?: string;
  /** 以下默认值是协议的一部分，只有测试会改。 */
  pairTimeoutMs?: number;
  heartbeatMs?: number;
  stallTimeoutMs?: number;
  log?(event: string, fields?: object): void;
}

/** 对端待发数据超过这个量就暂停读取。 */
const MAX_BACKLOG_BYTES = 256 * 1024;
const SHUTDOWN_GRACE_MS = 3000;

export function writeLog(event: string, fields?: object) {
  console.log(JSON.stringify({ time: new Date().toISOString(), event, ...fields }));
}

function send(ws: WebSocket, message: ControlMessage) {
  ws.send(JSON.stringify(message));
}

/** 在升级前拒绝。发完就销毁 socket，不等对方关闭。 */
function refuse(socket: Duplex, status: string) {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
}

/** 单向转发。from 断开后，已收到的消息先发完再关闭 to。 */
function forward(from: WebSocket, to: WebSocket, stallTimeoutMs: number, debit?: (n: number) => number | false) {
  let stall: NodeJS.Timeout | undefined;
  let throttle: NodeJS.Timeout | undefined;
  function resume() {
    if (throttle || !from.isPaused || to.bufferedAmount > MAX_BACKLOG_BYTES) return;
    clearTimeout(stall);
    stall = undefined;
    from.resume();
  }
  from.on("message", (data, binary) => {
    if (from.readyState !== WebSocket.OPEN || to.readyState !== WebSocket.OPEN) return;
    if (!binary) return from.close(CloseCode.BinaryOnly, "binary messages only");
    const wait = debit?.(Array.isArray(data) ? data.reduce((n, part) => n + part.byteLength, 0) : data.byteLength);
    if (wait === false) return;
    if (wait) {
      clearTimeout(throttle);
      throttle = setTimeout(() => { throttle = undefined; resume(); }, wait);
    }
    to.send(data, { binary: true }, resume);
    if (!throttle && to.bufferedAmount <= MAX_BACKLOG_BYTES) return;
    from.pause();
    // 暂停期间发现不了 from 断开，to 又一直不读时只能靠期限收尾。
    stall ??= setTimeout(() => {
      from.terminate();
      to.terminate();
    }, stallTimeoutMs);
  });
  from.once("close", () => {
    clearTimeout(stall);
    clearTimeout(throttle);
    to.resume(); // 暂停中的连接读不到对方的关闭帧。
    to.close(CloseCode.PeerClosed, "peer closed");
  });
}

export async function startRelay(options: RelayOptions) {
  const { pairTimeoutMs = 10_000, heartbeatMs = 30_000, stallTimeoutMs = 60_000, log = writeLog } = options;
  const service = options.service && await managedService(options.service);
  const assistOnly = options.assistOnly === true;
  type Host = { ws: WebSocket; alive: boolean; busy: boolean; modern: boolean; managed?: ManagedHost };
  const hosts = new Map<string, Host>();
  /** 等待主机接通的客户端。调用后完成它的 WebSocket 升级，客户端已断开时返回 undefined。 */
  const waiting = new Map<string, (other?: WebSocket) => void>();
  const clientCounts = new Map<string, number>();
  const attempts = new Map<string, number>();
  const enrollments = new Map<string, number>();
  // 信令登记需要长期待命，给手机和健康检查保留连接额度。
  const registeredByIp = new Map<string, number>();
  const sha256 = (text: string) => createHash("sha256").update(text).digest();
  const tokenHash = sha256(options.accessToken);

  function clientIp(req: IncomingMessage) {
    const forwarded = options.trustProxy && req.headers["x-forwarded-for"];
    return (forwarded && String(forwarded).split(",").at(-1)?.trim()) || req.socket.remoteAddress || "unknown";
  }

  const server = createServer({ keepAlive: true, keepAliveInitialDelay: 30_000 }, (req, res) => {
    const https = options.trustProxy && req.headers["x-forwarded-proto"] === "https";
    const path = req.url?.split("?", 1)[0] ?? "";
    if (service && req.url === "/enroll" && req.method === "POST") {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Type", "text/plain");
      const secure = options.trustProxy ? req.headers["x-forwarded-proto"] === "https"
        : ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "");
      if (!secure) return res.writeHead(403).end();
      const ip = clientIp(req);
      const count = (enrollments.get(ip) ?? 0) + 1;
      if (count > 10 || (!enrollments.has(ip) && enrollments.size >= 10000)) return res.writeHead(429).end();
      enrollments.set(ip, count);
      const match = /^Tenon-Relay claim="([\w-]{32}|)", secret="([\w-]{43})"$/.exec(req.headers.authorization ?? "");
      if (!match) return res.writeHead(400).end();
      try {
        const token = service.enroll(match[2]!, match[1]!);
        return token ? res.writeHead(200).end(token) : res.writeHead(403).end();
      } catch {
        return res.writeHead(503).end();
      }
    }
    if (service?.publicAdmin && (path === "/admin" || path.startsWith("/admin/"))) {
      if (!https) {
        res.writeHead(403).end("HTTPS required");
        return;
      }
      if (path === "/admin") {
        res.writeHead(308, { Location: "/admin/" }).end();
        return;
      }
      return service.publicAdmin(req, res, path.slice("/admin".length), clientIp(req));
    }
    // 使用站内地址，不带上查询参数。关闭公网后台后，浏览器不应沿用缓存的跳转。
    if (path === "/" && service?.publicAdmin && https && (req.method === "GET" || req.method === "HEAD")) {
      res.writeHead(302, { Location: "/admin/", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" }).end();
      return;
    }
    const healthy = req.url === "/healthz";
    res.writeHead(healthy ? 200 : 404).end(healthy ? "ok\n" : "");
  });
  const wss = new WebSocketServer({
    noServer: true, maxPayload: assistOnly ? MAX_SIGNAL_BYTES : MAX_MESSAGE_BYTES, perMessageDeflate: false,
    // 版本不符时也要选一个，否则浏览器直接判定握手失败，读不到关闭码。
    handleProtocols: offered => [...offered][0]!,
  });

  function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    let ws: WebSocket | undefined;
    // 回调同步执行。请求不合法或 socket 已断开时，ws 自行结束连接，不回调。
    wss.handleUpgrade(req, socket, head, opened => { ws = opened; });
    ws?.on("error", () => {}); // 出错后 ws 会接着触发 close。
    return ws;
  }

  async function sendPublicAddress(ws: WebSocket, requestHost?: string) {
    const address = options.publicAddress ?? await resolvePublicAddress(requestHost);
    if (address && ws.readyState === WebSocket.OPEN) send(ws, { type: "publicAddress", address });
  }

  function register(ws: WebSocket, routeId: string, assist: boolean, requestHost?: string, modern = false, hash?: string) {
    const host: Host = { ws, alive: true, busy: false, modern };
    const replaced = hosts.get(routeId);
    hosts.set(routeId, host);
    replaced?.ws.close(CloseCode.Replaced, "replaced");
    ws.on("pong", () => { host.alive = true; });
    ws.once("close", code => {
      if (hosts.get(routeId) === host) hosts.delete(routeId);
      if (!assist) log("host closed", { route: routeId.slice(0, 9), code });
    });
    if (assist) {
      // 公共入口不解析来访者指定的 Host，不记录配对路由。
      ws.on("message", unexpected);
      ws.send(JSON.stringify({ type: "registered", stunAddress: options.publicAddress }));
      return;
    }
    if (service) host.managed = service.register(routeId, hash, ws);
    else send(ws, { type: "registered" });
    log("host registered", { route: routeId.slice(0, 9), replaced: !!replaced });
    if (!service || options.publicAddress) void sendPublicAddress(ws, requestHost);
  }

  /** 主机接通前不回应升级请求，客户端此时发不出消息，也就没有数据要缓存。 */
  function wait(req: IncomingMessage, socket: Duplex, head: Buffer, host: Host, routeId: string, rtc: boolean) {
    const ticket = !rtc && service && host.managed ? service.ticket(host.managed) : undefined;
    if (ticket?.limited) return refuse(socket, "429 Too Many Requests");
    clientCounts.set(routeId, (clientCounts.get(routeId) ?? 0) + 1);
    const connectionId = randomBytes(32).toString("base64url");
    const drop = () => { socket.destroy(); };
    function stop() {
      clearTimeout(timer);
      waiting.delete(connectionId);
      socket.off("data", drop).off("end", drop);
    }
    function accept() {
      stop();
      return upgrade(req, socket, head);
    }
    const timer = setTimeout(() => {
      log("host timeout", { route: routeId.slice(0, 9) });
      ticket?.failed();
      accept()?.close(CloseCode.HostTimeout, "host did not connect");
    }, pairTimeoutMs);
    // 保持读取才能发现客户端断开。升级完成前就发数据的不是合规客户端。
    socket.on("data", drop).on("end", drop);
    socket.once("close", () => {
      stop();
      const left = clientCounts.get(routeId)! - 1;
      if (left) clientCounts.set(routeId, left);
      else clientCounts.delete(routeId);
      log("client closed", { route: routeId.slice(0, 9) });
    });
    waiting.set(connectionId, other => {
      const client = accept();
      if (!server.listening) return; // 统一由 shutdown 以 1001 关闭，等待中的连接也一样。
      if (!client || !other) {
        (client ?? other)?.close(CloseCode.PeerClosed, "peer closed");
        return;
      }
      if (rtc) {
        signal(other, client, options.pairTimeoutMs ?? 15_000, true);
        return;
      }
      const debit = ticket?.attach(client, other);
      if (ticket && !debit) {
        client.close(CloseCode.PeerClosed, "registration changed");
        other.close(CloseCode.PeerClosed, "registration changed");
        return;
      }
      forward(client, other, stallTimeoutMs, debit);
      forward(other, client, stallTimeoutMs, debit);
    });
    send(host.ws, { type: "incoming", connectionId, channel: rtc ? "signal" : ticket?.channel });
    log("client waiting", { route: routeId.slice(0, 9) });
  }

  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    if (!server.listening) return socket.destroy();
    const path = req.url;
    const assist = path === "/assist/host" || path === "/assist/client";
    const protocol = assist ? ASSIST_PROTOCOL : PROTOCOL;
    if (assist ? !assistOnly && !service
      : assistOnly || (path !== "/host" && path !== "/data" && path !== "/client" && !(service && path === "/signal"))) {
      return refuse(socket, "404 Not Found");
    }
    const [version, id = ""] = (req.headers["sec-websocket-protocol"] ?? "").split(",").map(item => item.trim());

    // 有效的连接 ID 来自已认证的控制连接，不计入建连频率，免得手机重连拖累主机。
    const accept = version === PROTOCOL && path === "/data" ? waiting.get(id) : undefined;
    if (accept) {
      accept(upgrade(req, socket, head));
      return;
    }

    const ip = clientIp(req);
    function reject(code: number, reason: string) {
      log("rejected", { path, code, reason, ip });
      upgrade(req, socket, head)?.close(code, reason);
    }

    const count = (attempts.get(ip) ?? 0) + 1;
    attempts.set(ip, count);
    if (count > options.connectsPerMinute) {
      if (count === options.connectsPerMinute + 1) log("rate limited", { ip }); // 每分钟只记一次，避免刷日志。
      return refuse(socket, "429 Too Many Requests");
    }
    if (version !== protocol) return reject(CloseCode.UnsupportedVersion, "unsupported relay protocol");
    if (assist) {
      if (path === "/assist/host") {
        const secret = /^Tenon-Assist secret="([A-Za-z0-9_-]{43})"$/.exec(req.headers.authorization ?? "")?.[1];
        if (!secret || deriveRouteId(secret) !== id) return reject(CloseCode.RouteDenied, "route denied");
        const registrations = registeredByIp.get(ip) ?? 0;
        if (!hosts.has("assist:" + id) && (hosts.size >= Math.ceil(options.maxConnections * 0.75)
          || registrations >= options.connectsPerMinute)) return refuse(socket, "429 Too Many Requests");
        const ws = upgrade(req, socket, head);
        if (!ws) return;
        registeredByIp.set(ip, registrations + 1);
        ws.once("close", () => {
          const left = registeredByIp.get(ip)! - 1;
          if (left > 0) registeredByIp.set(ip, left);
          else registeredByIp.delete(ip);
        });
        register(ws, "assist:" + id, true);
        return;
      }
      const host = hosts.get("assist:" + id);
      if (!host || host.ws.readyState !== WebSocket.OPEN) return reject(CloseCode.HostOffline, "host offline");
      if (host.busy) return reject(CloseCode.RouteFull, "busy");
      const client = upgrade(req, socket, head);
      if (client) {
        host.busy = true;
        signal(host.ws, client, options.pairTimeoutMs ?? 15_000);
      }
      return;
    }
    if (path === "/data") return reject(CloseCode.InvalidConnectionId, "unknown, expired or used connection id");

    if (path === "/host") {
      const modern = req.headers["x-tenon-relay-service"] === "1";
      const [, token, secret] = /^Tenon-Relay token="([^"]*)", secret="([^"]+)"$/.exec(req.headers.authorization ?? "") ?? [];
      if (!secret || (service ? !modern : !token || !timingSafeEqual(sha256(token), tokenHash))) {
        return reject(CloseCode.Unauthorized, "invalid access token");
      }
      if (deriveRouteId(secret) !== id) return reject(CloseCode.RouteDenied, "route secret does not match");
      const registrations = registeredByIp.get(ip) ?? 0;
      if (service && !hosts.has(id) && (hosts.size >= Math.ceil(options.maxConnections * 0.75)
        || registrations >= options.connectsPerMinute)) return refuse(socket, "429 Too Many Requests");
      const ws = upgrade(req, socket, head);
      if (ws) {
        if (service) {
          registeredByIp.set(ip, registrations + 1);
          ws.once("close", () => {
            const left = registeredByIp.get(ip)! - 1;
            if (left) registeredByIp.set(ip, left); else registeredByIp.delete(ip);
          });
        }
        register(ws, id, false, req.headers.host, modern, token ? digest(token) : undefined);
      }
      return;
    }

    const host = hosts.get(id);
    if (!host) return reject(CloseCode.HostOffline, "host offline");
    if ((clientCounts.get(id) ?? 0) >= options.connectionsPerRoute) return reject(CloseCode.RouteFull, "too many connections");
    if (path === "/signal" && !host.modern) return reject(CloseCode.UnsupportedVersion, "signal unavailable");
    wait(req, socket, head, host, id, path === "/signal");
  });

  server.maxConnections = options.maxConnections;
  server.listen(options.port, options.host);
  await once(server, "listening").catch(async error => { await service?.close(); throw error; });
  const { port } = server.address() as AddressInfo;
  log("listening", { host: options.host, port });

  const heartbeat = setInterval(() => {
    for (const host of hosts.values()) {
      if (!host.alive) {
        host.ws.terminate();
        continue;
      }
      host.alive = false;
      host.ws.ping();
    }
  }, heartbeatMs);
  const attemptsReset = setInterval(() => { attempts.clear(); enrollments.clear(); }, 60_000);

  let closing: Promise<void> | undefined;
  async function shutdown() {
    log("shutting down");
    clearInterval(heartbeat);
    clearInterval(attemptsReset);
    const closed = once(server, "close");
    server.close();
    for (const accept of waiting.values()) accept();
    for (const ws of wss.clients) {
      ws.resume();
      ws.close(CloseCode.ShuttingDown, "relay shutting down");
    }
    const force = setTimeout(() => {
      server.closeAllConnections();
      for (const ws of wss.clients) ws.terminate();
    }, SHUTDOWN_GRACE_MS);
    await closed;
    clearTimeout(force);
    await service?.close();
  }

  return { port, adminPort: service?.adminPort, close: () => closing ??= shutdown() };
}
