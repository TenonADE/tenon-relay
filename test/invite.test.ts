import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { invite } from "../src/invite.js";

function installer() {
  const home = mkdtempSync(join(tmpdir(), "tenon-relay-install-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, "bin"), dir = join(home, "relay");
  mkdirSync(bin);
  const stub = (name: string, script: string) =>
    writeFileSync(join(bin, name), "#!/bin/sh\n" + script, { mode: 0o700 });
  stub("uname", "echo Linux");
  stub("docker", `case "$*" in
    *inspect*) exit 1 ;;
    *"exec -T relay node dist/invite.js --bootstrap") [ ! -f "$HOME/no-invite" ] || exit 1; echo "initial-claim" ;;
    *"exec -T relay node dist/invite.js") echo "manual-claim" ;;
  esac`);
  stub("curl", "echo ok");
  if (process.platform === "darwin") {
    stub("mv", 'shift; exec /bin/mv "$@"');
    stub("stat", 'exec /usr/bin/stat -f "%Lp:%u" "$3"');
  }
  const env = { HOME: home, SHELL: "/bin/sh", TENON_RELAY_DIR: dir, PATH: bin + ":" + home + "/.local/bin:/usr/bin:/bin" };
  const run = (command: string, terminal = false) => {
    // 用系统 script 提供伪终端。所有命令、Docker 和配置都在临时目录中。
    const args = process.platform === "darwin"
      ? ["-q", "/dev/null", "/bin/sh", "-c", command] : ["-qec", command, "/dev/null"];
    return spawnSync(terminal ? "script" : "/bin/sh", terminal ? args : ["-c", command], {
      env, timeout: 10_000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    });
  };
  const install = (terminal = false) => run("sh deploy/install.sh relay.example.com", terminal);
  const config = join(dir, "relay.env");
  const token = () => readFileSync(config, "utf8").match(/^TENON_RELAY_ADMIN_TOKEN=(.+)$/m)![1]!;
  return { home, dir, config, token, install, run };
}

it("安装时容器用户能读管理页面，管理凭据仅部署者可读，重复运行保留配置", () => {
  const { dir, config, token, install, run } = installer();
  const first = install();
  expect(first.status).toBe(0);
  expect(first.stdout).toContain("跳过初始凭据");
  expect(first.stdout).toContain("https://relay.example.com/admin/");
  expect(first.stdout).toContain("tenon-relay admin");
  expect(first.stdout).toContain("tenon-relay invite");
  expect(first.stdout).not.toContain("initial-claim");
  expect((first.stdout + first.stderr).includes(token())).toBe(false);
  const redirected = run("tenon-relay admin");
  expect(redirected.status).toBe(1);
  expect((redirected.stdout + redirected.stderr).includes(token())).toBe(false);
  const before = readFileSync(config, "utf8");
  expect(before).toMatch(/^TENON_RELAY_ADMIN_TOKEN=[a-f0-9]{64}$/m);
  expect(statSync(config).mode & 0o777).toBe(0o600);
  expect(statSync(join(dir, "admin")).mode & 0o005).toBe(0o005);
  for (const file of ["package.json", "admin/index.html", "admin/admin.js", "admin/admin.css"]) {
    expect(statSync(join(dir, file)).mode & 0o004).toBe(0o004);
  }
  const again = install(true);
  expect(again.status).toBe(0);
  expect(again.stdout.includes(token())).toBe(false);
  expect(readFileSync(config, "utf8")).toEqual(before);
});

it("首次签发失败时保留管理方式，提示用 invite 重新生成", () => {
  const { home, install, run } = installer();
  writeFileSync(join(home, "no-invite"), "");
  const first = install(true);
  expect(first.status).toBe(1);
  expect(first.stdout).toContain("首次接入凭据未生成");
  expect(first.stdout).toContain("tenon-relay admin");
  expect(first.stdout).toContain("tenon-relay invite");
  expect(run("tenon-relay invite", true).stdout).toContain("manual-claim");
});

it("管理地址和密钥兼容 Compose 配置的引号与行尾注释，重跑不显示密钥", () => {
  const { install, config, token, run } = installer();
  expect(install().status).toBe(0);
  const key = token();
  writeFileSync(config, readFileSync(config, "utf8")
    .replace("PUBLIC_ADMIN=1", "PUBLIC_ADMIN=0 # 仅本机")
    .replace("ADMIN_PORT=8790", 'ADMIN_PORT = "9876" # 本机端口')
    .replace(key, "'" + key + "' # 管理员"));
  const again = install(true);
  expect(again.status).toBe(0);
  expect(again.stdout).toContain("http://127.0.0.1:9876/");
  expect(again.stdout.includes(key)).toBe(false);
  const admin = run("tenon-relay admin", true);
  expect(admin.status).toBe(0);
  expect(admin.stdout.split(/\r?\n/).includes("管理员密钥  " + key)).toBe(true);
  expect(admin.stdout).not.toContain("https://relay.example.com");
});

it("首次安装在终端分开显示管理员密钥与接入凭据，重跑不重复，admin 可私下查看", () => {
  const { config, token, install, run } = installer();
  const first = install(true);
  expect(first.status).toBe(0);
  const key = token();
  expect(first.stdout).toContain("Tenon 中继部署成功");
  expect(first.stdout).toContain("wss://relay.example.com");
  expect(first.stdout).toContain("https://relay.example.com/admin/");
  expect(first.stdout.split(key)).toHaveLength(2);
  expect(first.stdout.indexOf("initial-claim")).toBeGreaterThan(first.stdout.indexOf(key));
  const again = install(true);
  expect(again.status).toBe(0);
  expect(again.stdout.includes(key)).toBe(false);
  expect(again.stdout).not.toContain("initial-claim");
  const admin = run("tenon-relay admin", true);
  expect(admin.status).toBe(0);
  expect(admin.stdout.includes(key)).toBe(true);
  expect(admin.stdout).toContain("https://relay.example.com/admin/");
  expect(admin.stdout).not.toContain("claim");
  const invite = run("tenon-relay invite", true);
  expect(invite.stdout).toContain("manual-claim");
  expect(invite.stdout.includes(key)).toBe(false);
  writeFileSync(config, readFileSync(config, "utf8").replace("PUBLIC_ADMIN=1", "PUBLIC_ADMIN=0").replace("ADMIN_PORT=8790", "ADMIN_PORT=9876"));
  const local = run("tenon-relay admin", true);
  expect(local.stdout).toContain("http://127.0.0.1:9876/");
  expect(local.stdout).not.toContain("https://relay.example.com");
  expect(local.stdout.includes(key)).toBe(true);
  chmodSync(config, 0o644);
  const insecure = run("tenon-relay admin", true);
  expect(insecure.status).toBe(1);
  expect(insecure.stdout).toContain("0600");
  expect(insecure.stdout.includes(key)).toBe(false);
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
