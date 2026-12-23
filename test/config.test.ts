import { expect, test } from "vitest";
import { readConfig } from "../src/config.js";
import { accessToken } from "./helpers.js";

test("缺少、过短或含非法字符的访问令牌不能启动", () => {
  for (const token of [undefined, "", "short", accessToken + '"', accessToken + "\n"]) {
    expect(() => readConfig({ TENON_RELAY_ACCESS_TOKEN: token })).toThrow("TENON_RELAY_ACCESS_TOKEN");
  }
});

test("默认只监听本机，不信任代理", () => {
  expect(readConfig({ TENON_RELAY_ACCESS_TOKEN: accessToken })).toEqual({
    accessToken, host: "127.0.0.1", port: 8787, trustProxy: false, connectionsPerRoute: 16, connectsPerMinute: 120,
    maxConnections: 1000,
  });
});

test("拒绝无效的数值和开关", () => {
  for (const env of [
    { TENON_RELAY_PORT: "70000" }, { TENON_RELAY_PORT: "abc" },
    { TENON_RELAY_CONNECTIONS_PER_ROUTE: "0" }, { TENON_RELAY_TRUST_PROXY: "yes" },
  ]) {
    expect(() => readConfig({ TENON_RELAY_ACCESS_TOKEN: accessToken, ...env })).toThrow(Object.keys(env)[0]);
  }
});
