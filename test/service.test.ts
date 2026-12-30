import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { Ledger, digest } from "../src/ledger.js";
import { readConfig } from "../src/config.js";
import { PROTOCOL } from "../src/protocol.js";
import { Peer, client, control, data, relay, route } from "./helpers.js";

const adminToken = randomBytes(32).toString("hex");
const options = { database: ":memory:", adminToken, adminPort: 0, ordinaryMonthly: null, ordinaryRate: 1024 * 1024 };
const header = { "x-tenon-relay-service": "1" };

function enroll(port: number, target: ReturnType<typeof route>, claim = "") {
  return fetch("http://127.0.0.1:" + port + "/enroll", {
    method: "POST", headers: { authorization: `Tenon-Relay claim="${claim}", secret="${target.secret}"` },
  });
}

async function start(overrides = {}) {
  const server = await relay({ service: { ...options, ...overrides }, accessToken: "" });
  const base = "http://127.0.0.1:" + server.adminPort;
  async function api(path = "", body?: object) {
    const response = await fetch(base + "/api/keys" + path, {
      method: body ? "POST" : "GET",
      headers: { authorization: "Bearer " + adminToken, "content-type": "application/json" },
      body: body && JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return await response.json() as any;
  }
  async function host(token: string, target = route()) {
    const socket = control(server.port, target, token, header);
    const status = await socket.json();
    return { socket, status, target };
  }
  return { ...server, base, api, host };
}

it("默认不发新密钥，已签发资格跨重启保留，停发和单独停用互不影响", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tenon-grants-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const database = join(dir, "relay.db");
  const a = await start({ database });
  const home = route();
  expect((await enroll(a.port, home)).status).toBe(403);
  expect((await a.api()).autoIssue.enabled).toBe(false);
  await a.api("/auto-issue", { enabled: true, monthly: 4096 });
  const first = await enroll(a.port, home);
  expect(first.headers.get("cache-control")).toBe("no-store");
  const key = await first.text();
  expect(key).toMatch(/^[\w-]{32}$/);
  await a.close();
  const b = await start({ database });
  expect(await (await enroll(b.port, home)).text()).toBe(key);
  expect((await b.host(key, home)).status).toMatchObject({ tier: "full", remainingBytes: 4096 });
  expect((await enroll(b.port, home)).status).toBe(403);
  await b.api("/auto-issue", { enabled: false, monthly: null });
  expect((await enroll(b.port, route())).status).toBe(403);
  const other = route();
  expect((await b.host(key, other)).status.tier).toBe("full");
  const view = await b.api();
  expect(view.keys).toHaveLength(1);
  expect(view.keys[0]).toMatchObject({ automatic: true, computers: 2, expires: null });
  await b.api("/" + view.keys[0].id + "/disable", {});
  await b.api("/auto-issue", { enabled: true });
  expect((await enroll(b.port, other)).status).toBe(403);
  expect((await enroll(b.port, home)).status).toBe(403);
  expect((await b.host(key)).status.keyStatus).toBe("disabled");
  for (const value of [home.secret, key]) {
    expect(JSON.stringify(view) + a.logs.join("") + b.logs.join("")).not.toContain(value);
    expect(readFileSync(database).includes(value)).toBe(false);
  }
});

it("部署凭据只允许本机管理员签发，单一领取方，禁用公开自动签发也能领取", async () => {
  const { api, port, host, base } = await start();
  const { code } = await api("/invite", { bootstrap: true });
  const repeat = await fetch(base + "/api/keys/invite", { method: "POST", headers: { ...authenticated, "content-type": "application/json" }, body: '{"bootstrap":true}' });
  expect(repeat.status).toBe(409);
  const target = route();
  const [first, second] = await Promise.all([enroll(port, target, code), enroll(port, route(), code)]);
  expect([first.status, second.status].sort()).toEqual([200, 403]);
  const token = await (first.ok ? first : second).text();
  expect(token).not.toBe(code);
  expect((await host(token, target)).status.tier).toBe("full");
  expect((await enroll(port, target, code)).status).toBe(403);
  expect((await enroll(port, route())).status).toBe(403);
  const next = await api("/invite", {});
  expect((await enroll(port, route(), next.code)).status).toBe(200);
  const web = await relay({ service: options, trustProxy: true });
  expect((await fetch("http://127.0.0.1:" + web.port + "/admin/api/keys/invite", {
    method: "POST", headers: { ...authenticated, "content-type": "application/json" }, body: "{}",
  })).status).toBe(404);
  expect((await enroll(web.port, route())).status).toBe(403);
});

it("自动签发按来源限频，领取凭据会过期", async () => {
  const { port } = await start();
  for (let i = 0; i < 10; i++) expect((await enroll(port, route())).status).toBe(403);
  expect((await enroll(port, route())).status).toBe(429);
  let now = Date.now();
  const ledger = new Ledger(":memory:", null, () => now);
  const invite = ledger.invite(false)!;
  expect(ledger.invite(true)).toBeUndefined();
  now = invite.expires;
  expect(ledger.enroll(route().secret, invite.code)).toBeUndefined();
  ledger.close();
});

it("自动密钥的站点预算和单密钥额度分别生效，手动密钥和基础流量不受影响", () => {
  let now = Date.UTC(2026, 0, 10);
  const db = new Ledger(":memory:", null, () => now, 10);
  db.setPolicy(true, 7);
  const a = db.status(digest(db.enroll(route().secret, "")!));
  const bHash = digest(db.enroll(route().secret, "")!);
  const b = db.status(bHash);
  const manual = db.issue("专用");
  expect(db.charge(a.key, a.cap, 6)).toBe("sent");
  expect(db.charge(a.key, a.cap, 2)).toBe("blocked");
  expect(db.status(bHash).message.remainingBytes).toBe(4);
  expect(db.charge(b.key, b.cap, 4)).toBe("last");
  expect(db.status(bHash).message).toMatchObject({ tier: "ordinary", keyStatus: "exhausted" });
  expect(db.charge(manual.id, null, 22)).toBe("sent");
  expect(db.charge(0, null, 22)).toBe("sent");
  expect(db.report().autoIssue.used).toBe(10);
  now = Date.UTC(2026, 1, 1);
  expect(db.status(bHash).message).toMatchObject({ tier: "full", remainingBytes: 7 });
  db.close();
});

it("独立镜像的控制消息与协议生成物一致", () => {
  const generated = new URL("../../protocol/ts/src/generated/relay.ts", import.meta.url);
  expect(readFileSync(new URL("../src/generated/relay.ts", import.meta.url))).toEqual(readFileSync(generated));
});

it("启用管理端必须单独配置管理员凭据，不能把静态令牌并入多密钥模式", () => {
  expect(() => readConfig({ TENON_RELAY_DATABASE: "test.sqlite" })).toThrow(/ADMIN_TOKEN/);
  expect(() => readConfig({ TENON_RELAY_DATABASE: "test.sqlite", TENON_RELAY_ADMIN_TOKEN: adminToken, TENON_RELAY_ACCESS_TOKEN: adminToken })).toThrow();
  expect(readConfig({ TENON_RELAY_DATABASE: "test.sqlite", TENON_RELAY_ADMIN_TOKEN: adminToken }).relay.service?.adminPort).toBe(8790);
});

const https = { "x-forwarded-proto": "https", "x-forwarded-for": "192.0.2.1" };
const authenticated = { ...https, authorization: "Bearer " + adminToken };

it("只将可信 HTTPS 代理的首页访问引导到本实例管理后台，不转发查询参数", async () => {
  const { port } = await relay({ service: options, trustProxy: true });
  const origin = "http://127.0.0.1:" + port;
  for (const method of ["GET", "HEAD"]) {
    const response = await fetch(origin + "/?from=install", { method, headers: https, redirect: "manual" });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/admin/");
    expect(response.headers.get("cache-control")).toBe("no-store");
  }
  const login = await fetch(origin, { headers: https });
  expect(login.url).toBe(origin + "/admin/");
  expect(await login.text()).toContain("管理员令牌");
  expect((await fetch(origin, { method: "POST", headers: https, redirect: "manual" })).status).toBe(404);
  expect((await fetch(origin, { redirect: "manual" })).headers.has("location")).toBe(false);
  const direct = await relay({ service: options, trustProxy: false });
  expect((await fetch("http://127.0.0.1:" + direct.port, { headers: https, redirect: "manual" })).headers.has("location")).toBe(false);
  expect(await (await fetch(origin + "/healthz", { headers: https })).text()).toBe("ok\n");
});

it("默认在 HTTPS /admin 提供页面，管理操作需要独立凭据", async () => {
  const config = readConfig({ TENON_RELAY_DATABASE: ":memory:", TENON_RELAY_ADMIN_TOKEN: adminToken,
    TENON_RELAY_ADMIN_PORT: "0", TENON_RELAY_TRUST_PROXY: "1" });
  const { port } = await relay({ service: config.relay.service, trustProxy: config.relay.trustProxy });
  const root = "http://127.0.0.1:" + port;
  const url = root + "/admin";
  expect((await fetch(url)).status).toBe(403);
  const page = await fetch(url, { headers: https });
  expect(page.url).toBe(url + "/");
  expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  const html = await page.text();
  for (const asset of ["./admin.css", "./admin.js"]) {
    expect(html).toContain(asset);
    const response = await fetch(new URL(asset, page.url), { headers: https });
    expect(response.status).toBe(200);
    if (asset.endsWith(".js")) expect(await response.text()).toContain('"./api/keys"');
  }
  const api = url + "/api/keys";
  expect((await fetch(api, { headers: https })).status).toBe(401);
  expect((await fetch(api, { headers: { ...authenticated, "x-forwarded-proto": "http" } })).status).toBe(403);
  const result = await fetch(api, { method: "POST", headers: { ...authenticated, "content-type": "application/json" },
    body: JSON.stringify({ name: "小组" }) });
  expect(result.status).toBe(200);
  const { token } = await result.json() as { token: string };
  expect(token).toHaveLength(32);
  expect((await fetch(api, { headers: { ...https, authorization: "Bearer " + token } })).status).toBe(401);
  const report = await fetch(api, { headers: authenticated });
  expect(await report.json()).toMatchObject({ keys: [{ name: "小组" }] });
  expect((await fetch(root + "/api/keys", { headers: authenticated })).status).toBe(404);
});

it("按代理追加的客户端 IP 限制连续失败，成功或到期后恢复，不影响本机登录", async () => {
  const { port, adminPort } = await relay({ service: options, trustProxy: true });
  const api = "http://127.0.0.1:" + port + "/admin/api/keys";
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
  onTestFinished(() => clock.mockRestore());
  async function fail(times: number) {
    for (let i = 0; i < times; i++) {
      const headers = { ...https, "x-forwarded-for": "192.0.2." + i + ", 192.0.2.1", authorization: "Bearer wrong" };
      expect((await fetch(api, { headers })).status).toBe(401);
    }
  }
  await fail(4);
  expect((await fetch(api, { headers: authenticated })).status).toBe(200);
  await fail(5);
  const locked = await fetch(api, { headers: authenticated });
  expect(locked.status).toBe(429);
  expect(locked.headers.get("retry-after")).toBe("60");
  expect((await fetch(api, { headers: { ...authenticated, "x-forwarded-for": "192.0.2.2" } })).status).toBe(200);
  expect((await fetch("http://127.0.0.1:" + adminPort + "/api/keys", { headers: authenticated })).status).toBe(200);
  clock.mockReturnValue(Date.now() + 60_001);
  expect((await fetch(api, { headers: authenticated })).status).toBe(200);
});

it("关闭公网管理时页面和接口都不可用，保留本机管理，未信任代理时忽略 HTTPS 请求头", async () => {
  const env = { TENON_RELAY_DATABASE: ":memory:", TENON_RELAY_ADMIN_TOKEN: adminToken, TENON_RELAY_ADMIN_PORT: "0" };
  expect(() => readConfig({ ...env, TENON_RELAY_PUBLIC_ADMIN: "no" })).toThrow(/PUBLIC_ADMIN/);
  const service = readConfig({ ...env, TENON_RELAY_PUBLIC_ADMIN: "0" }).relay.service;
  const { port, adminPort } = await relay({ service, trustProxy: true });
  for (const path of ["/", "/admin", "/admin/", "/admin/admin.js", "/admin/api/keys"]) {
    expect((await fetch("http://127.0.0.1:" + port + path, { headers: authenticated, redirect: "manual" })).status).toBe(404);
  }
  expect((await fetch("http://127.0.0.1:" + adminPort + "/")).status).toBe(200);
  const direct = await relay({ service: options });
  expect((await fetch("http://127.0.0.1:" + direct.port + "/admin/", { headers: authenticated })).status).toBe(403);
});

it("管理端独立认证，普通接入、完整密钥和公开端口根路径无法读取管理信息", async () => {
  const { base, port, api, host, logs } = await start();
  const key = await api("", { name: "小组" });
  expect(key.token).toHaveLength(32);
  expect((await fetch(base + "/api/keys")).status).toBe(401);
  expect((await fetch(base + "/api/keys", { headers: { authorization: "Bearer " + key.token } })).status).toBe(401);
  expect((await fetch("http://127.0.0.1:" + port + "/api/keys")).status).toBe(404);
  expect((await fetch(base + "/")).headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  expect((await host("")).status).toMatchObject({ tier: "ordinary" });
  expect((await host(adminToken)).status).toMatchObject({ tier: "ordinary", keyStatus: "invalid" });
  const summary = JSON.stringify(await api()) + logs.join(" ");
  for (const value of [key.token, digest(key.token), adminToken]) expect(summary).not.toContain(value);
});

it("共享密钥两端合计扣一次出站，额度耗尽后所有路由切普通，别的密钥不受影响", async () => {
  const { port, api, host } = await start();
  const key = await api("", { name: "共用", monthly: 7 });
  const second = await api("", { name: "独用" });
  const a = await host(key.token), b = await host(key.token), c = await host(second.token);
  async function link(h: typeof a, expected: string) {
    const phone = client(port, h.target.id);
    let msg;
    do { msg = await h.socket.json(); } while (msg.type === "registered");
    expect(msg.channel).toBe(expected);
    const computer = data(port, msg.connectionId);
    await Promise.all([phone.opened, computer.opened]);
    return { phone, computer };
  }
  const first = await link(a,"full"), next = await link(b,"full"), other = await link(c,"full");
  first.phone.ws.send(Buffer.from("1234"));
  expect((await first.computer.next()).toString()).toBe("1234");
  next.computer.ws.send(Buffer.from("abc"));
  expect((await next.phone.next()).toString()).toBe("abc");
  await Promise.all([first.phone.closed,next.phone.closed]);
  const ordinary = await link(a,"ordinary");
  ordinary.phone.ws.send(Buffer.from("ab"));
  await ordinary.computer.next();
  const view = await api();
  expect(view.keys.find((item: { id: number }) => item.id===key.id)).toMatchObject({ computers: 2, used: 7, state: "exhausted" });
  expect(view.ordinary.used).toBe(2);
  other.phone.ws.send(Buffer.alloc(8));
  expect(await other.computer.next()).toHaveLength(8);
  await api("/" + key.id + "/policy", { monthly: 10, expires: null });
  await ordinary.phone.closed;
  const resumed = await link(a, "full");
  await api("/" + key.id + "/disable", {});
  await resumed.phone.closed;
  expect((await host(key.token)).status.keyStatus).toBe("disabled");
  await api("/" + key.id + "/enable", {});
  const fresh = await api("/" + key.id + "/rotate", {});
  expect((await host(key.token)).status.keyStatus).toBe("invalid");
  expect((await host(fresh.token)).status.remainingBytes).toBe(3);
});

it("普通中转连续读取大页时限速而不断线，全站额度用尽后保留信令和完整档", async () => {
  const block = Buffer.alloc(600_000);
  const { port, api, host } = await start({ ordinaryRate: 512 * 1024, ordinaryMonthly: block.length * 3 });
  const { socket, target } = await host("");
  const phone = client(port, target.id);
  const computer = data(port, (await socket.json()).connectionId);
  await Promise.all([phone.opened, computer.opened]);
  const startAt = performance.now();
  for (let i = 0; i < 3; i++) computer.ws.send(block);
  for (let i = 0; i < 3; i++) expect(await phone.next()).toHaveLength(block.length);
  expect(performance.now() - startAt).toBeGreaterThan(100);
  expect((await api()).ordinary.used).toBe(3 * block.length);
  await expect(client(port, target.id).opened).rejects.toThrow(/429/);
  const signal = new Peer(port, "/signal", [PROTOCOL, target.id]);
  const call = await socket.json();
  expect(call.channel).toBe("signal");
  await Promise.all([signal.opened, data(port, call.connectionId).opened]);
  const key = await api("", { name: "完整" });
  const full = await host(key.token);
  expect(full.status.tier).toBe("full");
  const other = client(port, full.target.id);
  const dataSocket = data(port, (await full.socket.json()).connectionId);
  await Promise.all([other.opened, dataSocket.opened]);
  dataSocket.ws.send(Buffer.from("hello"));
  expect((await other.next()).toString()).toBe("hello");
});

it("配对信令只收四个有序帧，不占中转额度", async () => {
  const { port, api, host } = await start();
  const key = await api("", { name:"测试", monthly: 1 });
  const { socket, target } = await host(key.token);
  const phone = new Peer(port, "/signal", [PROTOCOL, target.id]);
  const incoming = await socket.json();
  expect(incoming.channel).toBe("signal");
  const computer = data(port,incoming.connectionId);
  await Promise.all([computer.opened,phone.opened]);
  for (const [from,to] of [[phone,computer],[computer,phone],[phone,computer],[computer,phone]] as const) {
    from.ws.send(Buffer.from([1,1,2,3]));
    expect(await to.next()).toEqual(Buffer.from([1,1,2,3]));
  }
  await phone.closed;
  expect((await api()).keys[0].used).toBe(0);
});

it("重启保留账本。超额帧不扣量，换月恢复，已停用的授权仍停用", () => {
  const dir = mkdtempSync(join(tmpdir(),"tenon-ledger-"));
  const file = join(dir,"keys.sqlite");
  let now = Date.UTC(2027,0,31,23,59);
  let db = new Ledger(file, null, () => now);
  onTestFinished(() => { db.close(); rmSync(dir, { recursive: true }); });
  const a = db.issue("团队",10), b=db.issue("短期",10,now+1000);
  expect(db.charge(a.id,10,6)).toBe("sent");
  expect(db.charge(a.id,10,5)).toBe("blocked");
  db.failure(a.id);
  db.close(); db = new Ledger(file,null,()=>now);
  expect(db.status(digest(a.token)).message.keyStatus).toBe("exhausted");
  expect(db.report().keys[1]).toMatchObject({total:6,used:6,failures:1});
  now+=120000;
  expect(db.status(digest(a.token)).message.remainingBytes).toBe(10);
  expect(db.status(digest(b.token)).message.keyStatus).toBe("disabled");
  db.change(a.id,"disable",{});
  now=Date.UTC(2027,2,1);
  expect(db.report().keys[1]).toMatchObject({state:"disabled",total:6,used:0,failures:0});
});
