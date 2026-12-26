import { expect, test } from "vitest";
import { readConfig } from "../src/config.js";
import { accessToken } from "./helpers.js";

test("缺少、过短或含非法字符的访问令牌不能启动", () => {
  for (const token of [undefined, "", "short", accessToken + '"', accessToken + "\n"]) {
    expect(() => readConfig({ TENON_RELAY_ACCESS_TOKEN: token })).toThrow("TENON_RELAY_ACCESS_TOKEN");
  }
});

test("默认 WebSocket 只监听本机、不信任代理，STUN 监听所有地址", () => {
  expect(readConfig({ TENON_RELAY_ACCESS_TOKEN: accessToken })).toEqual({
    relay: {
      accessToken, host: "127.0.0.1", port: 8787, trustProxy: false, connectionsPerRoute: 16, connectsPerMinute: 120,
      maxConnections: 1000,
    },
    stun: { host: "::", port: 3478 },
  });
});

test("信令专用模式不要求数据中继令牌，不能意外启用", () => {
  expect(readConfig({ TENON_RELAY_ASSIST_ONLY: "1" }).relay.assistOnly).toBe(true);
  expect(() => readConfig({ TENON_RELAY_ASSIST_ONLY: "true" })).toThrow("TENON_RELAY_ASSIST_ONLY");
  expect(() => readConfig({ TENON_RELAY_ASSIST_ONLY: "0" })).toThrow("TENON_RELAY_ACCESS_TOKEN");
});

test("STUN 可以换端口和监听地址，也可以关掉", () => {
  const stun = (env: NodeJS.ProcessEnv) => readConfig({ TENON_RELAY_ACCESS_TOKEN: accessToken, ...env }).stun;
  expect(stun({ TENON_RELAY_STUN_HOST: "0.0.0.0", TENON_RELAY_STUN_PORT: "13478" })).toEqual({ host: "0.0.0.0", port: 13478 });
  expect(stun({ TENON_RELAY_STUN_PORT: "off" })).toBeUndefined();
});

test("公网地址可以不填，填写后原样使用", () => {
  const publicAddress = (value: string) =>
    readConfig({ TENON_RELAY_ACCESS_TOKEN: accessToken, TENON_RELAY_PUBLIC_ADDRESS: value }).relay.publicAddress;
  expect(publicAddress("")).toBeUndefined();
  expect(publicAddress("10.0.0.5")).toBe("10.0.0.5");
});

test("拒绝无效的数值、开关和地址", () => {
  for (const env of [
    { TENON_RELAY_PORT: "70000" }, { TENON_RELAY_PORT: "abc" },
    { TENON_RELAY_CONNECTIONS_PER_ROUTE: "0" }, { TENON_RELAY_TRUST_PROXY: "yes" },
    { TENON_RELAY_STUN_PORT: "false" }, { TENON_RELAY_STUN_HOST: "localhost" },
    { TENON_RELAY_PUBLIC_ADDRESS: "relay.example.com" }, { TENON_RELAY_PUBLIC_ADDRESS: "2001:db8::1" },
  ]) {
    expect(() => readConfig({ TENON_RELAY_ACCESS_TOKEN: accessToken, ...env })).toThrow(Object.keys(env)[0]);
  }
});
