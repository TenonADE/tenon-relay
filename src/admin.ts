import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { digest, InputError, type Ledger } from "./ledger.js";

// 本机根路径和 HTTPS /admin/ 共用页面与认证，公网限速独立于本机入口。
export async function startAdmin(port: number, token: string, ledger: Ledger,
  report: () => unknown, changed: () => void) {
  const expected = Buffer.from(digest("Bearer " + token));
  const assets = new Map(["index.html", "admin.css", "admin.js"].map(name => [
    name === "index.html" ? "/" : "/" + name, {
      mime: name.endsWith(".html") ? "text/html" : name.endsWith(".css") ? "text/css" : "text/javascript",
      bytes: readFileSync(new URL("../admin/" + name, import.meta.url)),
    },
  ]));
  const failures = new Map<string, { count: number; until: number }>();
  async function handle(req: IncomingMessage, res: ServerResponse, path: string, ip?: string) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    const asset = assets.get(path);
    if (req.method === "GET" && asset) {
      res.writeHead(200, { "Content-Type": asset.mime + "; charset=utf-8" }).end(asset.bytes);
      return;
    }
    const reply = (status: number, value: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json;charset=utf-8" }).end(JSON.stringify(value));
    };
    if (!path.startsWith("/api/")) return reply(404, { error: "无此操作" });
    const now = Date.now();
    const previous = ip && failures.get(ip);
    const count = previous && previous.until > now ? previous.count : 0;
    if (previous && count >= 5) {
      res.setHeader("Retry-After", Math.ceil((previous.until - now) / 1000));
      return reply(429, { error: "登录失败次数过多，请稍后再试" });
    }
    if (!timingSafeEqual(expected, Buffer.from(digest(req.headers.authorization ?? "")))) {
      if (ip) failures.set(ip, { count: count + 1, until: now + 60_000 });
      return reply(401, { error: "管理员令牌无效" });
    }
    if (ip) failures.delete(ip);
    try {
      if (path === "/api/keys" && req.method === "GET") return reply(200, report());
      const action = /^\/api\/keys\/(\d+)\/(enable|disable|rotate|policy)$/.exec(path);
      const policy = path === "/api/keys/auto-issue";
      const localInvite = !ip && path === "/api/keys/invite";
      if (req.method !== "POST" || (path !== "/api/keys" && !action && !policy && !localInvite)) return reply(404, { error: "无此操作" });
      if (req.headers["content-type"] !== "application/json") return reply(415, { error: "仅接受 JSON" });
      let raw = "";
      req.setEncoding("utf8");
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 4096) return reply(413, { error: "请求过长" });
      }
      const body = JSON.parse(raw);
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new InputError("请求格式不正确");
      if (policy) return reply(200, ledger.setPolicy(body.enabled, body.monthly));
      if (localInvite) {
        const credential = ledger.invite(body.bootstrap === true);
        return credential ? reply(200, credential) : reply(409, { error: "已经完成初始化，请使用 tenon-relay invite" });
      }
      const result = action ? ledger.change(Number(action[1]), action[2]!, body) : ledger.issue(body.name, body.monthly, body.expires);
      changed();
      reply(200, result);
    } catch (error) {
      if (error instanceof InputError || error instanceof SyntaxError) return reply(400, { error: error.message });
      reply(500, { error: "保存失败，请检查数据库" });
    }
  }
  const server = createServer({ requestTimeout: 10_000, maxHeaderSize: 8192 },
    (req, res) => handle(req, res, req.url ?? ""));
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [ip, entry] of failures) if (entry.until <= now) failures.delete(ip);
  }, 60_000);
  return {
    handle,
    port: (server.address() as AddressInfo).port,
    async close() {
      clearInterval(sweep);
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
