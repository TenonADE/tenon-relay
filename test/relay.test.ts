import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { connect } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { MAX_FRAME_BYTES, protectedRecordByteLength } from "@tenonade/protocol/connection";
import { expect, onTestFinished, test } from "vitest";
import { WebSocket } from "ws";
import { CloseCode, MAX_MESSAGE_BYTES, PROTOCOL } from "../src/protocol.js";
import { deriveRouteId } from "../src/route-auth.js";
import { accessToken, client, control, data, online, pair, Peer, relay, route } from "./helpers.js";

function upgradeRequest(routeId: string) {
  return [
    "GET /client HTTP/1.1", "Host: relay", "Connection: Upgrade", "Upgrade: websocket", "Sec-WebSocket-Version: 13",
    "Sec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==", `Sec-WebSocket-Protocol: ${PROTOCOL}, ${routeId}`, "", "",
  ].join("\r\n");
}

function healthy(port: number) {
  return fetch(`http://127.0.0.1:${port}/healthz`, { headers: { connection: "close" } }).then(res => res.ok, () => false);
}

test("路由 ID 与文档中的样本一致，只接受规范的 32 字节密钥", () => {
  expect(deriveRouteId("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")).toBe("rt-botitheiydra4nmbie6j2ao3hutvqcanqyics3kivqxe6by7k4eq");
  expect(deriveRouteId("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh9")).toBeUndefined();
  expect(deriveRouteId("AAECAw")).toBeUndefined();
});

test("双向原样转发，主机接通前客户端不会打开", async () => {
  const { port, logs } = await relay();
  const { host, target } = await online(port);
  const phone = client(port, target.id);
  const { type, connectionId } = await host.json();
  expect(type).toBe("incoming");
  await sleep(50);
  expect(phone.ws.readyState).toBe(WebSocket.CONNECTING);

  const daemon = data(port, connectionId);
  await Promise.all([phone.opened, daemon.opened]);
  expect(phone.ws.protocol).toBe(PROTOCOL);
  const sent = Array.from({ length: 50 }, (_, i) => randomBytes(i * 7));
  for (const message of sent) {
    phone.ws.send(message);
    daemon.ws.send(message);
  }
  for (const message of sent) {
    expect(await daemon.next()).toEqual(message);
    expect(await phone.next()).toEqual(message);
  }

  const text = logs.join("\n");
  expect(text).toContain(target.id.slice(0, 9));
  for (const secret of [target.id, target.secret, accessToken, connectionId]) expect(text).not.toContain(secret);
});

test("转发最大消息，超过上限时断开两端", async () => {
  expect(MAX_MESSAGE_BYTES).toBe(protectedRecordByteLength(MAX_FRAME_BYTES));
  const { phone, daemon } = await pair((await relay()).port);
  const largest = randomBytes(MAX_MESSAGE_BYTES);
  phone.ws.send(largest);
  daemon.ws.send(largest);
  expect((await daemon.next()).equals(largest)).toBe(true);
  expect((await phone.next()).equals(largest)).toBe(true);
  phone.ws.send(randomBytes(MAX_MESSAGE_BYTES + 1));
  expect(await phone.closed).toBe(1009);
  expect(await daemon.closed).toBe(CloseCode.PeerClosed);
});

test("数据连接只收二进制消息", async () => {
  const { phone, daemon } = await pair((await relay()).port);
  phone.ws.send("text");
  expect(await phone.closed).toBe(CloseCode.BinaryOnly);
  expect(await daemon.closed).toBe(CloseCode.PeerClosed);
});

test("令牌错误或缺失时拒绝登记", async () => {
  const { port } = await relay();
  const target = route();
  expect(await control(port, target, accessToken + "x").closed).toBe(CloseCode.Unauthorized);
  expect(await new Peer(port, "/host", [PROTOCOL, target.id]).closed).toBe(CloseCode.Unauthorized);
  expect(await client(port, target.id).closed).toBe(CloseCode.HostOffline);
});

test("路由密钥不符时不能抢占路由", async () => {
  const { port } = await relay();
  const { host, target } = await online(port);
  expect(await control(port, { id: target.id, secret: route().secret }).closed).toBe(CloseCode.RouteDenied);
  expect(await control(port, { id: target.id, secret: "bad" }).closed).toBe(CloseCode.RouteDenied);
  expect(host.ws.readyState).toBe(WebSocket.OPEN);
  const phone = client(port, target.id);
  const daemon = data(port, (await host.json()).connectionId);
  await Promise.all([phone.opened, daemon.opened]);
});

test("主机不在线时立即拒绝", async () => {
  const { port } = await relay();
  expect(await client(port, route().id).closed).toBe(CloseCode.HostOffline);
  const { host, target } = await online(port);
  host.ws.close();
  await host.closed;
  expect(await client(port, target.id).closed).toBe(CloseCode.HostOffline);
});

test("连接 ID 只能用一次", async () => {
  const { port } = await relay();
  const { phone, daemon, connectionId } = await pair(port);
  expect(await data(port, connectionId).closed).toBe(CloseCode.InvalidConnectionId);
  expect(await data(port, "unknown").closed).toBe(CloseCode.InvalidConnectionId);
  phone.ws.send("still open", { binary: true });
  expect((await daemon.next()).toString()).toBe("still open");
});

test("主机超时未接通时断开客户端，连接 ID 随之失效", async () => {
  const { port } = await relay({ pairTimeoutMs: 50 });
  const { host, target } = await online(port);
  const phone = client(port, target.id);
  const { connectionId } = await host.json();
  expect(await phone.closed).toBe(CloseCode.HostTimeout);
  expect(await data(port, connectionId).closed).toBe(CloseCode.InvalidConnectionId);
});

test("客户端在等待期间断开时，连接 ID 立即失效并释放名额", async () => {
  const { port, logs } = await relay({ connectionsPerRoute: 1 });
  const { host, target } = await online(port);
  const phone = client(port, target.id);
  const { connectionId } = await host.json();
  phone.ws.terminate();
  await expect.poll(() => logs.join()).toContain("client closed");
  expect(await data(port, connectionId).closed).toBe(CloseCode.InvalidConnectionId);
  client(port, target.id);
  expect((await host.json()).type).toBe("incoming");
});

test("升级完成前就发数据的客户端被断开，不缓存", async () => {
  const { port } = await relay();
  const { host, target } = await online(port);
  const socket = connect(port, "127.0.0.1");
  socket.on("error", () => {});
  socket.write(upgradeRequest(target.id));
  const { connectionId } = await host.json();
  const closed = once(socket, "close");
  socket.write("early");
  await closed;
  expect(await data(port, connectionId).closed).toBe(CloseCode.InvalidConnectionId);
});

test.each(["phone", "daemon"] as const)("%s 断开时先送达已发消息，再断开另一端", async side => {
  const pairing = await pair((await relay()).port);
  const other = pairing[side === "phone" ? "daemon" : "phone"];
  const last = randomBytes(MAX_MESSAGE_BYTES);
  pairing[side].ws.send(last);
  pairing[side].ws.close();
  expect((await other.next()).equals(last)).toBe(true);
  expect(await other.closed).toBe(CloseCode.PeerClosed);
});

test("一端异常断线时断开另一端，不影响控制连接", async () => {
  const { phone, daemon, host } = await pair((await relay()).port);
  phone.ws.terminate();
  expect(await daemon.closed).toBe(CloseCode.PeerClosed);
  expect(host.ws.readyState).toBe(WebSocket.OPEN);
});

test("接收端变慢时停止读取发送端，恢复后按序送达", async () => {
  const { phone, daemon } = await pair((await relay()).port);
  phone.ws.pause();
  const count = 1024;
  for (let i = 0; i < count; i++) {
    const message = Buffer.alloc(64 * 1024);
    message.writeUInt32BE(i);
    daemon.ws.send(message);
  }
  // 发送端积压不再减少，说明 relay 已停止读取。
  let before;
  do {
    before = daemon.ws.bufferedAmount;
    await sleep(200);
  } while (daemon.ws.bufferedAmount !== before);
  // 64 MiB 中只有内核缓冲和 relay 的有限积压离开了发送端。
  expect(before).toBeGreaterThan(48 * 1024 * 1024);

  // 反方向不受影响。
  phone.ws.send("up", { binary: true });
  expect((await daemon.next()).toString()).toBe("up");

  phone.ws.resume();
  for (let i = 0; i < count; i++) expect((await phone.next()).readUInt32BE()).toBe(i);
});

test.each(["phone", "daemon"] as const)("%s 持续不读取时到期断开两端并释放名额", async side => {
  const { port, logs } = await relay({ connectionsPerRoute: 1, stallTimeoutMs: 300 });
  const pairing = await pair(port);
  const other = pairing[side === "phone" ? "daemon" : "phone"];
  pairing[side].ws.pause();
  for (let i = 0; i < 1024; i++) other.ws.send(Buffer.alloc(64 * 1024));
  other.ws.close(); // 积压挡在关闭帧前面，relay 读不到，只能靠期限发现。
  await expect.poll(() => logs.join(), { timeout: 3000 }).toContain("client closed");
  expect(await other.closed).toBe(1006);
  pairing[side].ws.resume();
  expect(await pairing[side].closed).toBe(1006);
  client(port, pairing.target.id);
  expect((await pairing.host.json()).type).toBe("incoming");
});

test("期限内恢复读取的连接不会被断开", async () => {
  const { phone, daemon } = await pair((await relay({ stallTimeoutMs: 1000 })).port);
  for (let round = 0; round < 3; round++) {
    phone.ws.pause();
    for (let i = 0; i < 512; i++) daemon.ws.send(Buffer.alloc(64 * 1024));
    await sleep(500);
    phone.ws.resume();
    for (let i = 0; i < 512; i++) await phone.next();
  }
  await sleep(1100);
  daemon.ws.send("still open", { binary: true });
  expect((await phone.next()).toString()).toBe("still open");
});

test("每路由连接数超限时拒绝，断开后恢复", async () => {
  const { port, logs } = await relay({ connectionsPerRoute: 1 });
  const { target, phone, host } = await pair(port);
  expect(await client(port, target.id).closed).toBe(CloseCode.RouteFull);
  phone.ws.close();
  await expect.poll(() => logs.join()).toContain("client closed");
  client(port, target.id);
  expect((await host.json()).type).toBe("incoming");
});

test("按 IP 限制建连频率，未信任代理时忽略请求头", async () => {
  const direct = await relay({ connectsPerMinute: 2 });
  const { id } = route();
  // 超限在升级前拒绝，客户端看到的是连接失败。
  for (const code of [CloseCode.HostOffline, CloseCode.HostOffline, 1006]) {
    expect(await client(direct.port, id, { "x-forwarded-for": randomBytes(4).join(".") }).closed).toBe(code);
  }

  const proxied = await relay({ connectsPerMinute: 1, trustProxy: true });
  const attempt = (ip: string) => client(proxied.port, id, { "x-forwarded-for": ip }).closed;
  expect(await attempt("192.0.2.1")).toBe(CloseCode.HostOffline);
  expect(await attempt("192.0.2.2")).toBe(CloseCode.HostOffline);
  // 客户端自己写的前几项不可信，只看代理追加的最后一项。
  expect(await attempt("203.0.113.9, 192.0.2.1")).toBe(1006);
});

test("建连频率超限时回应 429 并立即释放连接，不等对方关闭", async () => {
  const { port } = await relay({ connectsPerMinute: 0, maxConnections: 1 });
  const socket = connect({ port, host: "127.0.0.1", allowHalfOpen: true });
  onTestFinished(() => { socket.destroy(); });
  socket.on("error", () => {});
  socket.write(upgradeRequest(route().id));
  const [response] = await once(socket, "data");
  expect(response.toString()).toMatch(/^HTTP\/1\.1 429 /);
  // 唯一的名额已经空出来，尽管这一端没有关闭。
  await expect.poll(() => healthy(port)).toBe(true);
});

test("总连接数达到上限时拒绝新连接，有空位后恢复", async () => {
  const { port } = await relay({ maxConnections: 2 });
  const { host, target } = await online(port);
  const phone = client(port, target.id);
  await host.json();
  expect(await client(port, target.id).closed).toBe(1006);
  expect(await healthy(port)).toBe(false);
  phone.ws.terminate();
  await expect.poll(() => healthy(port)).toBe(true);
});

test("新的控制连接取代旧的，已接通的连接不受影响", async () => {
  const { port } = await relay();
  const { host, target, phone, daemon } = await pair(port);
  const { host: next } = await online(port, target);
  expect(await host.closed).toBe(CloseCode.Replaced);
  phone.ws.send("kept", { binary: true });
  expect((await daemon.next()).toString()).toBe("kept");
  client(port, target.id);
  expect((await next.json()).type).toBe("incoming");
});

test("控制连接不回应心跳时断开", async () => {
  const { port } = await relay({ heartbeatMs: 50 });
  const { host: healthy } = await online(port);
  const target = route();
  const silent = new WebSocket(`ws://127.0.0.1:${port}/host`, [PROTOCOL, target.id], {
    autoPong: false, headers: { authorization: `Tenon-Relay token="${accessToken}", secret="${target.secret}"` },
  });
  const [code] = await once(silent, "close");
  expect(code).toBe(1006);
  expect(healthy.ws.readyState).toBe(WebSocket.OPEN);
});

test("版本不符时返回可读取的关闭码", async () => {
  const { port } = await relay();
  expect(await new Peer(port, "/client", ["tenon-relay.v0", route().id]).closed).toBe(CloseCode.UnsupportedVersion);
  expect(await new Peer(port, "/client", []).closed).toBe(CloseCode.UnsupportedVersion);
});

test("健康检查不含连接信息，其他路径返回 404", async () => {
  const { port } = await relay();
  await pair(port);
  const health = await fetch(`http://127.0.0.1:${port}/healthz`);
  expect([health.status, await health.text()]).toEqual([200, "ok\n"]);
  expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(404);
  const wrong = new WebSocket(`ws://127.0.0.1:${port}/other`);
  const [, response] = await once(wrong, "unexpected-response");
  expect(response.statusCode).toBe(404);
});

test("关闭服务时通知所有连接，包括等待中和不读取数据的", async () => {
  const server = await relay();
  const { host, target, phone, daemon } = await pair(server.port);
  const waiting = client(server.port, target.id);
  await host.json();
  const { phone: stuck } = await pair(server.port);
  stuck.ws.pause();
  await server.close();
  for (const peer of [host, phone, daemon, waiting]) expect(await peer.closed).toBe(CloseCode.ShuttingDown);
  await expect(fetch(`http://127.0.0.1:${server.port}/healthz`)).rejects.toThrow();
});
