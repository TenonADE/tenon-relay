import { lookup } from "node:dns/promises";
import { beforeEach, expect, test, vi } from "vitest";
import { accessToken, client, control, relay, route } from "./helpers.js";

vi.mock("node:dns/promises", { spy: true });
const resolve = vi.mocked(lookup) as unknown as ReturnType<typeof vi.fn<(name: string) => Promise<{ address: string; family: 4 }>>>;

// 只有 IP 走真实的 lookup，它不查 DNS。域名由各用例指定结果。
beforeEach(() => { resolve.mockReset(); });

function register(port: number, host: string) {
  const target = route();
  return { target, peer: control(port, target, accessToken, { host }) };
}

/** 登记后接入一个客户端，返回 incoming 之前收到的公网地址。 */
async function received(host: string, publicAddress?: string) {
  const { port, logs } = await relay({ publicAddress });
  const { target, peer } = register(port, host);
  expect(await peer.json()).toEqual({ type: "registered" });
  client(port, target.id);
  const message = await peer.json();
  expect(logs.join()).not.toMatch(/relay\.example|8\.8\.4\.4|198\.18/);
  return message.type === "publicAddress" ? message.address : undefined;
}

test("Host 是域名时解析，去掉端口", async () => {
  resolve.mockResolvedValue({ address: "8.8.4.4", family: 4 });
  expect(await received("relay.example.com:8443")).toBe("8.8.4.4");
  expect(resolve).toHaveBeenCalledWith("relay.example.com", { family: 4 });
});

test("填写的地址优先，不解析也不判断是否公网", async () => {
  expect(await received("relay.example.com", "10.0.0.5")).toBe("10.0.0.5");
  expect(resolve).not.toHaveBeenCalled();
});

test("Host 是公网 IPv4 时直接使用", async () => {
  expect(await received("8.8.4.4:8787")).toBe("8.8.4.4");
});

test.each([
  "127.0.0.1:8787", "10.0.0.5", "100.64.0.1", "169.254.1.1", "172.31.0.1", "192.168.1.8", "198.19.255.255", "224.0.0.1", "255.255.255.255",
])("Host 是非公网地址 %s 时不发", async host => {
  expect(await received(host)).toBeUndefined();
});

test("域名解析到 Fake-IP 或解析失败时不发", async () => {
  resolve.mockResolvedValueOnce({ address: "198.18.0.7", family: 4 });
  expect(await received("relay.example.com")).toBeUndefined();
  resolve.mockRejectedValueOnce(new Error("ENOTFOUND relay.example.com"));
  expect(await received("relay.example.com")).toBeUndefined();
});

test("解析未完成时照常登记和接入，主机断开后不再发送", async () => {
  const { promise, resolve: finish } = Promise.withResolvers<{ address: string; family: 4 }>();
  resolve.mockReturnValue(promise);
  const { port, logs } = await relay();
  const [left, stayed] = [register(port, "relay.example.com"), register(port, "relay.example.com")];
  for (const { peer } of [left, stayed]) expect(await peer.json()).toEqual({ type: "registered" });
  client(port, stayed.target.id);
  expect((await stayed.peer.json()).type).toBe("incoming");

  left.peer.ws.close();
  await expect.poll(() => logs.join()).toContain("host closed");
  finish({ address: "8.8.4.4", family: 4 });
  expect(await stayed.peer.json()).toEqual({ type: "publicAddress", address: "8.8.4.4" });
});
