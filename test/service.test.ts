import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { Ledger, digest } from "../src/ledger.js";
import { readConfig } from "../src/config.js";
import { PROTOCOL } from "../src/protocol.js";
import { Peer, client, control, data, relay, route } from "./helpers.js";

const adminToken = randomBytes(32).toString("hex");
const options = { database: ":memory:", adminToken, adminPort: 0, ordinaryMonthly: null, ordinaryRate: 1024 * 1024 };
const header = { "x-tenon-relay-service": "1" };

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

it("独立镜像的控制消息与协议生成物一致", () => {
  const generated = new URL("../../protocol/ts/src/generated/relay.ts", import.meta.url);
  expect(readFileSync(new URL("../src/generated/relay.ts", import.meta.url))).toEqual(readFileSync(generated));
});

it("启用管理端必须单独配置管理员凭据，不能把静态令牌并入多密钥模式", () => {
  expect(() => readConfig({ TENON_RELAY_DATABASE: "test.sqlite" })).toThrow(/ADMIN_TOKEN/);
  expect(() => readConfig({ TENON_RELAY_DATABASE: "test.sqlite", TENON_RELAY_ADMIN_TOKEN: adminToken, TENON_RELAY_ACCESS_TOKEN: adminToken })).toThrow();
  expect(readConfig({ TENON_RELAY_DATABASE: "test.sqlite", TENON_RELAY_ADMIN_TOKEN: adminToken }).relay.service?.adminPort).toBe(8790);
});

it("管理端独立认证，普通接入、完整密钥和公开端口无法读取管理信息", async () => {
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
