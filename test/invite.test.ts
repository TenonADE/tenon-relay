import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { invite } from "../src/invite.js";

it("安装时容器用户能读管理页面，管理凭据仅部署者可读，重复运行保留配置", () => {
  const home = mkdtempSync(join(tmpdir(), "tenon-relay-install-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, "bin"), dir = join(home, "relay");
  mkdirSync(bin);
  const stub = (name: string, script: string) =>
    writeFileSync(join(bin, name), "#!/bin/sh\n" + script, { mode: 0o700 });
  stub("uname", "echo Linux");
  stub("docker", 'case "$*" in *inspect*) exit 1;; *"exec -T"*) exit 2;; esac');
  stub("curl", "echo ok");
  if (process.platform === "darwin") {
    stub("mv", 'shift; exec /bin/mv "$@"');
    stub("stat", 'exec /usr/bin/stat -f "%Lp:%u" "$3"');
  }
  const install = () => spawnSync("/bin/sh", ["deploy/install.sh", "relay.example.com"], {
    env: { HOME: home, TENON_RELAY_DIR: dir, PATH: bin + ":/usr/bin:/bin" }, encoding: "utf8",
  });
  const first = install();
  expect(first.status).toBe(0);
  expect(first.stdout).toContain("跳过初始凭据");
  const config = join(dir, "relay.env");
  const before = readFileSync(config, "utf8");
  expect(before).toMatch(/^TENON_RELAY_ADMIN_TOKEN=[a-f0-9]{64}$/m);
  expect(statSync(config).mode & 0o777).toBe(0o600);
  expect(statSync(join(dir, "admin")).mode & 0o005).toBe(0o005);
  for (const file of ["package.json", "admin/index.html", "admin/admin.js", "admin/admin.css"]) {
    expect(statSync(join(dir, file)).mode & 0o004).toBe(0o004);
  }
  expect(install().status).toBe(0);
  expect(readFileSync(config, "utf8")).toEqual(before);
});

it("部署邀请只向本机管理端认证，重复初始化不重复发码，接入凭据不含管理员令牌", async () => {
  const token = randomBytes(32).toString("hex");
  const code = randomBytes(24).toString("base64url");
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/api/keys/invite" || req.headers.authorization !== "Bearer " + token ||
        req.headers["content-type"] !== "application/json") return res.writeHead(401).end();
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(body);
    if (requests.length === 2) return res.writeHead(409).end();
    res.end(JSON.stringify({ code, expires: Date.now() + 600_000 }));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => { server.close(); });
  const env = { TENON_RELAY_ADMIN_TOKEN: token, TENON_RELAY_DOMAIN: "Relay.Example.Com",
    TENON_RELAY_ADMIN_PORT: String((server.address() as AddressInfo).port) };
  expect(await invite(env, true)).toEqual("tenon-relay:claim:wss://relay.example.com#" + code);
  expect(await invite(env, true)).toBeUndefined();
  expect(await invite(env, false)).not.toContain(token);
  expect(requests).toEqual(['{"bootstrap":true}', '{"bootstrap":true}', "{}"]);
  await expect(invite({ ...env, TENON_RELAY_DOMAIN: "relay.example.com#other" }, false)).rejects.toThrow("域名");
  await expect(invite({ ...env, TENON_RELAY_ADMIN_TOKEN: "a".repeat(32) }, false)).rejects.toThrow("HTTP 401");
});

it("领取失败不回显敏感响应，也不跟随重定向", async () => {
  let calls = 0;
  const server = createServer((_req, res) => {
    if (++calls === 1) return res.writeHead(307, { location: "/another" }).end();
    res.end("invalid-secret");
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => { server.close(); });
  const env = { TENON_RELAY_ADMIN_TOKEN: "x".repeat(32), TENON_RELAY_DOMAIN: "relay.example.com",
    TENON_RELAY_ADMIN_PORT: String((server.address() as AddressInfo).port) };
  await expect(invite(env, false)).rejects.toThrow("无法连接");
  expect(calls).toBe(1);
  await expect(invite(env, false)).rejects.toThrow(/^未取得有效接入凭据$/);
});
