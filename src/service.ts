import { WebSocket } from "ws";
import { startAdmin } from "./admin.js";
import { Ledger, type Registration } from "./ledger.js";
import { MAX_MESSAGE_BYTES } from "./protocol.js";

export interface ServiceOptions {
  database: string;
  adminPort: number;
  publicAdmin?: boolean;
  adminToken: string;
  ordinaryMonthly: number | null;
  autoMonthly?: number | null;
  ordinaryRate: number;
}
type Host = { hash?: string; route: string; ws: WebSocket; key: number; last: string };
type Pipe = {
  key: number; host: Host; cap: number | null; first: WebSocket; second: WebSocket;
};

/** 身份校验后在主机控制连接上告知档位，客户端不能选择数据中转档位。 */
export async function managedService(options: ServiceOptions) {
  const ledger = new Ledger(options.database, options.ordinaryMonthly, Date.now, options.autoMonthly);
  const hosts = new Set<Host>();
  const pipes = new Set<Pipe>();
  const buckets = new Map<string, { at: number; credit: number }>();
  const count = (id: number) => ({
    online: new Set([...hosts].filter(h => h.key === id).map(h => h.route)).size,
    connections: [...pipes].filter(p => p.key === id).length,
  });
  function report() {
    const view = ledger.report();
    return { autoIssue: view.autoIssue, keys: view.keys.map(k => ({ ...k, ...count(k.id) })), ordinary: { ...view.ordinary, ...count(0) } };
  }
  function notify(host: Host, key: number, status: Registration) {
    host.key = key;
    const text = JSON.stringify(status);
    if (host.last !== text && host.ws.readyState === WebSocket.OPEN) {
      host.ws.send(text);
      host.last = text;
    }
  }
  function end(pipe: Pipe) {
    if (!pipes.delete(pipe)) return;
    pipe.first.close(4411, "relay tier changed");
    pipe.second.close(4411, "relay tier changed");
  }
  function refresh() {
    // 额度变更同时处理同一把密钥下所有电脑，包括主机控制连接先断开的数据连接。
    const statuses = new Map<string | undefined, ReturnType<Ledger["status"]>>();
    function current(h: Host) {
      let result = statuses.get(h.hash);
      if (!result) { result = ledger.status(h.hash); statuses.set(h.hash, result); }
      return result;
    }
    for (const host of hosts) {
      const state = current(host);
      notify(host, state.key, state.message);
    }
    for (const pipe of pipes) {
      const state = current(pipe.host);
      const key = state.message.tier === "full" ? state.key : 0;
      if (pipe.key !== key) end(pipe);
      else pipe.cap = state.cap;
    }
    for (const [route, bucket] of buckets) if (Date.now() - bucket.at > 60_000) buckets.delete(route);
  }
  const admin = await startAdmin(options.adminPort, options.adminToken, ledger, report, refresh)
    .catch(error => { ledger.close(); throw error; });
  const clock = setInterval(refresh, 2000);
  clock.unref();
  return {
    adminPort: admin.port,
    publicAdmin: options.publicAdmin === false ? undefined : admin.handle,
    enroll: (secret: string, code: string) => ledger.enroll(secret, code),
    register(route: string, hash: string | undefined, ws: WebSocket) {
      const host: Host = { route, hash, ws, key: 0, last: "" };
      hosts.add(host);
      ws.once("close", () => hosts.delete(host));
      const state = ledger.status(hash, route);
      notify(host, state.key, state.message);
      return host;
    },
    ticket(host: Host) {
      const status = ledger.status(host.hash);
      notify(host, status.key, status.message);
      const channel = status.message.tier!;
      const key = channel === "full" ? status.key : 0;
      return {
        channel,
        limited: !key && ledger.ordinaryExhausted(),
        failed() { ledger.failure(key); },
        attach(first: WebSocket, second: WebSocket) {
          const current = ledger.status(host.hash);
          if (channel !== current.message.tier || host.ws.readyState !== WebSocket.OPEN
            || (key && key !== current.key)) return;
          const pipe = { first, second, cap: current.cap, key, host };
          pipes.add(pipe);
          first.once("close", () => pipes.delete(pipe));
          second.once("close", () => pipes.delete(pipe));
          return (bytes: number) => {
            if (!pipes.has(pipe)) return false;
            // 普通通道由服务端按路由控制突发和持续用量，不能只相信客户端自报。
            let wait = 0;
            if (!key) {
              const now = Date.now();
              const rate = options.ordinaryRate;
              const burst = Math.max(MAX_MESSAGE_BYTES, rate * 2);
              const bucket = buckets.get(host.route) ?? { at: now, credit: burst };
              bucket.credit = Math.min(burst, bucket.credit + Math.max(0, now-bucket.at)*rate/1000) - bytes;
              bucket.at = now;
              buckets.set(host.route, bucket);
              // 长历史的下一帧等额度恢复再读，避免断开重连反复重传同一页。
              wait = Math.max(0, Math.ceil(-bucket.credit * 1000 / rate));
            }
            let result;
            try { result = ledger.charge(key, pipe.cap, bytes); }
            catch { end(pipe); return false; }
            if (result !== "sent") {
              // 用完最后一帧，先排入发送队列再关闭。下一帧的原子扣量仍会拒绝。
              if (result === "blocked") end(pipe);
              queueMicrotask(refresh);
            }
            return result === "blocked" ? false : wait;
          };
        },
      };
    },
    async close() {
      clearInterval(clock);
      await admin.close();
      ledger.close();
    },
  };
}
export type ManagedHost = ReturnType<Awaited<ReturnType<typeof managedService>>["register"]>;
