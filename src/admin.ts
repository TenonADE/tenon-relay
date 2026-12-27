import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { digest, InputError, type Ledger } from "./ledger.js";

// 独立的回环端口，与公网的 /host 和 /client 没有共用的请求处理入口。
export async function startAdmin(port: number, token: string, ledger: Ledger,
  report: () => unknown, changed: () => void) {
  const expected = Buffer.from(digest("Bearer " + token));
  const assets = new Map(["index.html", "admin.css", "admin.js"].map(name => [
    name === "index.html" ? "/" : "/" + name, {
      mime: name.endsWith(".html") ? "text/html" : name.endsWith(".css") ? "text/css" : "text/javascript",
      bytes: readFileSync(new URL("../admin/" + name, import.meta.url)),
    },
  ]));
  const server = createServer({ requestTimeout: 10_000, maxHeaderSize: 8192 }, async (req, res) => {
    const path = req.url ?? "";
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
    if (!timingSafeEqual(expected, Buffer.from(digest(req.headers.authorization ?? "")))) {
      return reply(401, { error: "管理员凭据无效" });
    }
    try {
      if (path === "/api/keys" && req.method === "GET") return reply(200, report());
      const action = /^\/api\/keys\/(\d+)\/(enable|disable|rotate|policy)$/.exec(path);
      if (req.method !== "POST" || (path !== "/api/keys" && !action)) return reply(404, { error: "无此操作" });
      if (req.headers["content-type"] !== "application/json") return reply(415, { error: "仅接受 JSON" });
      let raw = "";
      req.setEncoding("utf8");
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 4096) return reply(413, { error: "请求过长" });
      }
      const body = JSON.parse(raw);
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new InputError("请求格式不正确");
      const result = action ? ledger.change(Number(action[1]), action[2]!, body) : ledger.issue(body.name, body.monthly, body.expires);
      changed();
      reply(200, result);
    } catch (error) {
      if (error instanceof InputError || error instanceof SyntaxError) return reply(400, { error: error.message });
      reply(500, { error: "保存失败，请检查数据库" });
    }
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return {
    port: (server.address() as AddressInfo).port,
    async close() {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
