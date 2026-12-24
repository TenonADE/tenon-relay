import { createSocket } from "node:dgram";
import { once } from "node:events";
import { isIPv6 } from "node:net";
import { crc32 } from "node:zlib";
import { writeLog } from "./relay.js";

export interface StunOptions {
  /** 监听的 IP。`::` 同时接收 IPv4 和 IPv6。 */
  host: string;
  port: number;
  /** 以下默认值只有测试会改。 */
  requestsPerMinute?: number;
  maxSources?: number;
  log?(event: string, fields?: object): void;
}

const HEADER_BYTES = 20;
const MAGIC_COOKIE = 0x2112a442;
const FINGERPRINT = 0x8028;
/** RFC 5389 定义的必须理解的属性。Binding 不认证，用不到它们的内容。 */
const KNOWN_ATTRIBUTES = new Set([0x0001, 0x0006, 0x0008, 0x0009, 0x000a, 0x0014, 0x0015, 0x0020]);

/** 监听 `::` 时，IPv4 来源写作 `::ffff:192.0.2.1`，仍按 IPv4 返回 4 字节。 */
export function addressBytes(address: string): Buffer {
  const ipv4 = /^(?:::ffff:)?(\d+\.\d+\.\d+\.\d+)$/.exec(address)?.[1];
  if (ipv4) return Buffer.from(ipv4.split(".").map(Number));
  const [head, tail] = address.split("%")[0]!.split("::").map(part => part ? part.split(":") : []);
  const right = tail ?? [];
  const groups = [...head!, ...Array<string>(8 - head!.length - right.length).fill("0"), ...right];
  return Buffer.from(groups.map(group => group.padStart(4, "0")).join(""), "hex");
}

function attribute(type: number, value: Buffer) {
  const bytes = Buffer.alloc(4 + Math.ceil(value.length / 4) * 4);
  bytes.writeUInt16BE(type, 0);
  bytes.writeUInt16BE(value.length, 2);
  value.copy(bytes, 4);
  return bytes;
}

/** 返回对 Binding 请求的响应。不是格式正确的 Binding 请求时返回 undefined。 */
export function answer(request: Buffer, ip: Buffer, port: number): Buffer | undefined {
  if (request.length < HEADER_BYTES || request.length % 4 || request.readUInt16BE(0) !== 0x0001
    || request.readUInt16BE(2) !== request.length - HEADER_BYTES || request.readUInt32BE(4) !== MAGIC_COOKIE) return;

  const unknown: number[] = [];
  for (let offset = HEADER_BYTES; offset < request.length;) {
    const type = request.readUInt16BE(offset);
    const end = offset + 4 + Math.ceil(request.readUInt16BE(offset + 2) / 4) * 4;
    if (end > request.length) return;
    if (type === FINGERPRINT) {
      // 必须是最后一个属性，值是前面所有字节的 CRC32 异或固定常量。
      if (end !== request.length || end !== offset + 8
        || request.readUInt32BE(offset + 4) !== (crc32(request.subarray(0, offset)) ^ 0x5354554e) >>> 0) return;
    } else if (type < 0x8000 && !KNOWN_ATTRIBUTES.has(type)) {
      unknown.push(type);
    }
    offset = end;
  }

  let type: number;
  let body: Buffer;
  if (unknown.length) {
    type = 0x0111;
    // 420 Unknown Attribute，并列出不认识的属性。
    body = Buffer.concat([
      attribute(0x0009, Buffer.from([0, 0, 4, 20])),
      attribute(0x000a, Buffer.from(unknown.flatMap(item => [item >> 8, item & 0xff]))),
    ]);
  } else {
    type = 0x0101;
    const mask = request.subarray(4, HEADER_BYTES); // magic cookie 加事务 ID
    const xored = ip.map((byte, i) => byte ^ mask[i]!);
    const xoredPort = port ^ (MAGIC_COOKIE >>> 16);
    body = attribute(0x0020, Buffer.from([0, ip.length === 4 ? 1 : 2, xoredPort >> 8, xoredPort & 0xff, ...xored]));
  }
  const header = Buffer.from(request.subarray(0, HEADER_BYTES));
  header.writeUInt16BE(type, 0);
  header.writeUInt16BE(body.length, 2);
  return Buffer.concat([header, body]);
}

/** 日志不记来源地址。 */
export async function startStun(options: StunOptions) {
  const { host, requestsPerMinute = 120, maxSources = 10_000, log = writeLog } = options;
  const counts = new Map<string, number>();
  let limited = false;

  /** UDP 来源可以伪造，所以来源数也有上限，记满后本分钟不再回应新来源。 */
  function allow(ip: Buffer) {
    const key = ip.toString("hex", 0, 8); // 一个用户通常有整段 IPv6 /64，合并计数。
    const count = counts.get(key) ?? 0;
    if (count < requestsPerMinute && (count || counts.size < maxSources)) {
      counts.set(key, count + 1);
      return true;
    }
    if (!limited) log("stun rate limited"); // 每分钟只记一次，避免刷日志。
    limited = true;
    return false;
  }

  const socket = createSocket(isIPv6(host) ? "udp6" : "udp4");
  socket.on("message", (request, source) => {
    if (!source.port) return; // 伪造的 0 端口无法回应，send 会抛错。
    const ip = addressBytes(source.address);
    const response = answer(request, ip, source.port);
    if (response && allow(ip)) socket.send(response, source.port, source.address, () => {}); // 发不出去就当丢包。
  });
  socket.bind(options.port, host);
  try {
    await once(socket, "listening");
  } catch (error) {
    throw new Error(`STUN cannot listen on UDP: ${(error as Error).message} (change TENON_RELAY_STUN_HOST or TENON_RELAY_STUN_PORT, or set the port to off)`);
  }
  socket.on("error", error => log("stun error", { code: (error as NodeJS.ErrnoException).code }));
  const { port } = socket.address();
  log("stun listening", { host, port });

  const reset = setInterval(() => {
    counts.clear();
    limited = false;
  }, 60_000);

  return {
    port,
    async close() {
      clearInterval(reset);
      const closed = once(socket, "close");
      socket.close();
      await closed;
    },
  };
}
