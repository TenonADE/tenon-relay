import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { onTestFinished } from "vitest";
import { WebSocket } from "ws";
import { MAX_MESSAGE_BYTES, PROTOCOL } from "../src/protocol.js";
import { startRelay, type RelayOptions } from "../src/relay.js";
import { deriveRouteId } from "../src/route-auth.js";

export const accessToken = "test-access-token-0123456789abcdef";

export async function relay(options: Partial<RelayOptions> = {}) {
  const logs: string[] = [];
  const server = await startRelay({
    accessToken, host: "127.0.0.1", port: 0, trustProxy: false, connectionsPerRoute: 16, connectsPerMinute: 1000, maxConnections: 1000,
    log: (event, fields) => logs.push(JSON.stringify({ event, ...fields })),
    ...options,
  });
  onTestFinished(() => server.close());
  return { ...server, logs };
}

export function route() {
  const secret = randomBytes(32).toString("base64url");
  return { secret, id: deriveRouteId(secret)! };
}

/** 从连接建立起就收集消息，测试不必抢在消息到达前监听。 */
export class Peer {
  readonly ws: WebSocket;
  readonly opened: Promise<unknown>;
  readonly closed: Promise<number>;
  private messages: Buffer[] = [];
  private wake?: () => void;

  constructor(port: number, path: string, protocols: string[], headers: Record<string, string> = {}) {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, protocols, {
      headers, perMessageDeflate: false, maxPayload: MAX_MESSAGE_BYTES * 2,
    });
    this.ws.on("error", () => {});
    this.opened = once(this.ws, "open");
    this.opened.catch(() => {});
    this.closed = new Promise(resolve => this.ws.once("close", resolve));
    this.ws.on("message", (data: Buffer) => {
      this.messages.push(data);
      this.wake?.();
    });
    onTestFinished(() => this.ws.terminate());
  }

  async next() {
    while (!this.messages.length) await new Promise<void>(resolve => { this.wake = resolve; });
    return this.messages.shift()!;
  }

  async json() {
    return JSON.parse((await this.next()).toString());
  }
}

export function control(port: number, { id, secret }: { id: string; secret: string }, token = accessToken, headers = {}) {
  return new Peer(port, "/host", [PROTOCOL, id], { authorization: `Tenon-Relay token="${token}", secret="${secret}"`, ...headers });
}

export async function online(port: number, target = route()) {
  const host = control(port, target);
  await host.next();
  return { host, target };
}

export function client(port: number, id: string, headers?: Record<string, string>) {
  return new Peer(port, "/client", [PROTOCOL, id], headers);
}

export function data(port: number, connectionId: string) {
  return new Peer(port, "/data", [PROTOCOL, connectionId]);
}

export async function pair(port: number, target = route()) {
  const { host } = await online(port, target);
  const phone = client(port, target.id);
  const { connectionId } = await host.json();
  const daemon = data(port, connectionId);
  await Promise.all([phone.opened, daemon.opened]);
  return { host, target, phone, daemon, connectionId };
}
