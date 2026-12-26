import { expect, test } from "vitest";
import { ASSIST_PROTOCOL, MAX_SIGNAL_BYTES } from "../src/assist.js";
import { CloseCode, PROTOCOL } from "../src/protocol.js";
import { client, control, data, Peer, relay, route } from "./helpers.js";

function register(port: number, { id, secret }: ReturnType<typeof route>) {
  return new Peer(port, "/assist/host", [ASSIST_PROTOCOL, id], { authorization: `Tenon-Assist secret="${secret}"` });
}

const open = (port: number, id: string) => new Peer(port, "/assist/client", [ASSIST_PROTOCOL, id]);

async function connected(timeout?: number) {
  const { port, logs } = await relay({ assistOnly: true, publicAddress: "203.0.113.12", pairTimeoutMs: timeout });
  const target = route();
  const host = register(port, target);
  expect(await host.json()).toEqual({ type: "registered", stunAddress: "203.0.113.12" });
  const phone = open(port, target.id);
  await phone.opened;
  return { port, host, phone, target, logs };
}

test("两个端点互斥，信令模式不暴露中继转发，普通模式不能匿名登记", async () => {
  const normal = await relay();
  const { port } = await relay({ assistOnly: true });
  const target = route();
  for (const peer of [control(port, target), client(port, target.id), data(port, "abc"), register(normal.port, target), open(normal.port, target.id)]) {
    await expect(peer.opened).rejects.toThrow("404");
  }
  expect(await register(port, { ...target, secret: route().secret }).closed).toBe(CloseCode.RouteDenied);
  expect(await open(port, target.id).closed).toBe(CloseCode.HostOffline);
  expect(await new Peer(port, "/assist/client", [PROTOCOL, target.id]).closed).toBe(CloseCode.UnsupportedVersion);
});

test("每个配对一次只接一台，来回四条二进制消息立即关闭，不记录地址和密文", async () => {
  const { port, host, phone, target, logs } = await connected();
  expect(await open(port, target.id).closed).toBe(CloseCode.RouteFull);
  for (const [i, source] of [phone, host, phone, host].entries()) {
    const bytes = Buffer.from([1, 0, i, 9]);
    source.ws.send(bytes);
    expect(await (source === host ? phone : host).next()).toEqual(bytes);
  }
  expect(await phone.closed).toBe(1000);
  expect(await host.closed).toBe(1000);
  expect(await open(port, target.id).closed).toBe(CloseCode.HostOffline);
  expect(logs.join("")).not.toContain(target.id.slice(0, 9));
  expect(logs.join("")).not.toContain(target.secret);
});

test("拒绝首次配对、文本、方向错误、超限和连续发包", async () => {
  for (const bytes of [Buffer.from([1, 1]), "text", Buffer.alloc(4097)]) {
    const { phone, host } = await connected();
    phone.ws.send(bytes);
    expect(await host.closed).toBe(1008);
  }
  const { host, phone } = await connected();
  host.ws.send(Buffer.of(1, 0));
  expect(await phone.closed).toBe(1008);
  const another = await connected();
  another.phone.ws.send(Buffer.of(1, 0));
  another.phone.ws.send(Buffer.of(1, 0));
  expect(await another.phone.closed).toBe(1008);
  const large = await connected();
  large.phone.ws.send(Buffer.alloc(MAX_SIGNAL_BYTES + 1));
  expect(await large.phone.closed).toBe(1009);
  expect(await large.host.closed).toBe(CloseCode.PeerClosed);
});

test("待命登记不能挤满服务，手机仍能连接且释放后能再次登记", async () => {
  const { port } = await relay({ assistOnly: true, maxConnections: 4 });
  const targets = [route(), route(), route()];
  const hosts = targets.map(target => register(port, target));
  await Promise.all(hosts.map(host => host.json()));
  await expect(register(port, route()).opened).rejects.toThrow("429");
  const phone = open(port, targets[0]!.id);
  await phone.opened;
  phone.ws.close();
  await hosts[0]!.closed;
  expect(await register(port, route()).json()).toEqual({ type: "registered" });
});

test("握手超时、对端断开、频率超限时释放资源", async () => {
  const { phone, host } = await connected(80);
  expect(await phone.closed).toBe(CloseCode.HostTimeout);
  expect(await host.closed).toBe(CloseCode.HostTimeout);
  const again = await connected();
  again.host.ws.terminate();
  expect(await again.phone.closed).toBe(CloseCode.PeerClosed);
  const { port } = await relay({ assistOnly: true, connectsPerMinute: 1 });
  await open(port, route().id).closed;
  await expect(open(port, route().id).opened).rejects.toThrow("429");
});
