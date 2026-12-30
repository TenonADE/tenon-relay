import { isIP, isIPv4 } from "node:net";
import type { RelayOptions } from "./relay.js";
import type { StunOptions } from "./stun.js";

export function readConfig(env: NodeJS.ProcessEnv): { relay: RelayOptions; stun?: StunOptions } {
  function integer(name: string, fallback: number, min: number, max: number) {
    const value = Number(env[name] || fallback);
    if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer from ${min} to ${max}`);
    return value;
  }
  const mode = env.TENON_RELAY_ASSIST_ONLY || "0";
  if (mode !== "0" && mode !== "1") throw new Error("TENON_RELAY_ASSIST_ONLY must be 0 or 1");
  const accessToken = env.TENON_RELAY_ACCESS_TOKEN ?? "";
  const database = env.TENON_RELAY_DATABASE;
  const adminToken = env.TENON_RELAY_ADMIN_TOKEN ?? "";
  if (database && (mode === "1" || accessToken)) throw new Error("TENON_RELAY_DATABASE cannot be combined with legacy relay modes");
  if (database && !/^[A-Za-z0-9._~+/=-]{32,}$/.test(adminToken)) throw new Error("TENON_RELAY_ADMIN_TOKEN must have at least 32 characters");
  if (!database && mode !== "1" && !/^[A-Za-z0-9._~+/=-]{32,}$/.test(accessToken)) {
    throw new Error("TENON_RELAY_ACCESS_TOKEN must be at least 32 characters of A-Z a-z 0-9 . _ ~ + / = - (try: openssl rand -hex 32)");
  }
  const publicAdmin = env.TENON_RELAY_PUBLIC_ADMIN ?? "1";
  if (publicAdmin !== "0" && publicAdmin !== "1") throw new Error("TENON_RELAY_PUBLIC_ADMIN must be 0 or 1");
  const trustProxy = env.TENON_RELAY_TRUST_PROXY || "0";
  if (trustProxy !== "0" && trustProxy !== "1") throw new Error("TENON_RELAY_TRUST_PROXY must be 0 or 1");
  const stunHost = env.TENON_RELAY_STUN_HOST || "::";
  if (!isIP(stunHost)) throw new Error("TENON_RELAY_STUN_HOST must be an IP address");
  const publicAddress = env.TENON_RELAY_PUBLIC_ADDRESS || undefined;
  if (publicAddress && !isIPv4(publicAddress)) throw new Error("TENON_RELAY_PUBLIC_ADDRESS must be an IPv4 address");
  const relay = {
    accessToken,
    ...(database && { service: { database, adminToken, publicAdmin: publicAdmin === "1", adminPort: integer("TENON_RELAY_ADMIN_PORT", 8790, 0, 65535),
      ordinaryMonthly: env.TENON_RELAY_PUBLIC_MONTHLY_BYTES ? integer("TENON_RELAY_PUBLIC_MONTHLY_BYTES", 0, 1, Number.MAX_SAFE_INTEGER) : null,
      autoMonthly: env.TENON_RELAY_AUTO_MONTHLY_BYTES ? integer("TENON_RELAY_AUTO_MONTHLY_BYTES", 0, 1, Number.MAX_SAFE_INTEGER) : null,
      ordinaryRate: integer("TENON_RELAY_PUBLIC_BYTES_PER_SECOND", 262144, 1024, 1_073_741_824),
    } }),
    ...(mode === "1" && { assistOnly: true }),
    host: env.TENON_RELAY_HOST || "127.0.0.1",
    port: integer("TENON_RELAY_PORT", 8787, 0, 65_535),
    trustProxy: trustProxy === "1",
    connectionsPerRoute: integer("TENON_RELAY_CONNECTIONS_PER_ROUTE", 16, 1, 1000),
    connectsPerMinute: integer("TENON_RELAY_CONNECTS_PER_MINUTE", 120, 1, 100_000),
    maxConnections: integer("TENON_RELAY_MAX_CONNECTIONS", 1000, 1, 100_000),
    publicAddress,
  };
  if (env.TENON_RELAY_STUN_PORT === "off") return { relay };
  return { relay, stun: { host: stunHost, port: integer("TENON_RELAY_STUN_PORT", 3478, 0, 65_535) } };
}
