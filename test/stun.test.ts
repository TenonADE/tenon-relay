import { createSocket } from "node:dgram";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { crc32 } from "node:zlib";
import { expect, onTestFinished, test, vi } from "vitest";
import { addressBytes, answer, startStun, type StunOptions } from "../src/stun.js";

const hex = (text: string) => Buffer.from(text.replaceAll(/\s/g, ""), "hex");

// RFC 5769 第 2.1 节的请求。
const sampleRequest = hex(`
  00010058 2112a442 b7e7a701bc34d686fa87dfae
  80220010 5354554e207465737420636c69656e74
  00240004 6e0001ff
  80290008 932ff9b151263b36
  00060009 6576746a3a68367659202020
  00080014 9aeaa70cbfd8cb56781ef2b5b2d3f249c1b571a2
  80280004 e57a3bcf`);
const ip = addressBytes("192.0.2.1");

function request(attributes = "") {
  const body = hex(attributes);
  const header = hex("00010000 2112a442 b7e7a701bc34d686fa87dfae");
  header.writeUInt16BE(body.length, 2);
  return Buffer.concat([header, body]);
}

function patched(source: Buffer, offset: number, value: number) {
  const bytes = Buffer.from(source);
  bytes[offset] = value;
  return bytes;
}

async function stun(options: Partial<StunOptions> = {}) {
  const logs: string[] = [];
  const server = await startStun({
    host: "::", port: 0, log: (event, fields) => logs.push(JSON.stringify({ event, ...fields })), ...options,
  });
  onTestFinished(() => server.close().catch(() => {})); // 用例可能已关闭。
  return { ...server, logs };
}

async function client(host: string, port: number) {
  const socket = createSocket(host.includes(":") ? "udp6" : "udp4");
  onTestFinished(() => { socket.close(); });
  const received: Buffer[] = [];
  socket.on("message", message => received.push(message));
  socket.bind(0, host);
  await once(socket, "listening");
  return { port: socket.address().port, received, send: (message: Buffer) => socket.send(message, port, host) };
}

test("映射地址与 RFC 5769 的 IPv4、IPv6 样例响应一致", () => {
  expect(answer(request(), ip, 32853)).toEqual(hex(`
    0101000c 2112a442 b7e7a701bc34d686fa87dfae
    00200008 0001a147 e112a643`));
  expect(answer(request(), addressBytes("2001:db8:1234:5678:11:2233:4455:6677"), 32853)).toEqual(hex(`
    01010018 2112a442 b7e7a701bc34d686fa87dfae
    00200014 0002a147 0113a9faa5d3f179bc25f4b5bed2b9d9`));
});

test("RFC 5769 样例请求含未知的必须理解属性 PRIORITY，回应 420", () => {
  const response = answer(sampleRequest, ip, 32853)!;
  expect(response).toEqual(hex(`
    01110010 2112a442 b7e7a701bc34d686fa87dfae
    00090004 00000414
    000a0002 00240000`));
  expect(response.length).toBeLessThan(sampleRequest.length);
});

test("忽略用不到的已知属性和可选属性", () => {
  const response = answer(request("80220004 74657374 00060003 61626300 80290008 0000000000000000"), ip, 1);
  expect(response?.readUInt16BE(0)).toBe(0x0101);
});

test("解析压缩、映射和带网卡名的地址", () => {
  expect(addressBytes("::ffff:192.0.2.1")).toEqual(hex("c0000201"));
  expect(addressBytes("::1")).toEqual(hex("00000000000000000000000000000001"));
  expect(addressBytes("::")).toEqual(Buffer.alloc(16));
  expect(addressBytes("2001:db8::")).toEqual(hex("20010db8000000000000000000000000"));
  expect(addressBytes("fe80::a:1%en0")).toEqual(hex("fe8000000000000000000000000a0001"));
});

const malformed = {
  空包: Buffer.alloc(0),
  不足头部: request().subarray(0, 19),
  不是请求: patched(request(), 0, 0x01),
  其他方法: patched(request(), 1, 0x03),
  长度不符: patched(request(), 3, 4),
  长度不是四的倍数: Buffer.concat([patched(request(), 3, 2), Buffer.alloc(2)]),
  没有magic_cookie: patched(request(), 4, 0),
  属性越界: request("80220008 00000000"),
  校验值错误: patched(sampleRequest, sampleRequest.length - 1, 0),
  校验值不在末尾: (() => {
    const message = request("80280004 00000000 80220000");
    message.writeUInt32BE((crc32(message.subarray(0, 20)) ^ 0x5354554e) >>> 0, 24);
    return message;
  })(),
};

test.each(Object.entries(malformed))("丢弃错误包：%s", (_, message) => {
  expect(answer(message, ip, 1)).toBeUndefined();
});

test("监听 :: 时按来源返回 IPv4 或 IPv6 地址，错误包没有回应，日志没有来源", async () => {
  const { port, logs } = await stun();
  for (const host of ["127.0.0.1", "::1"]) {
    const peer = await client(host, port);
    for (const message of Object.values(malformed)) peer.send(message);
    peer.send(request());
    await expect.poll(() => peer.received).toEqual([answer(request(), addressBytes(host), peer.port)]);
  }
  expect(logs).toEqual([JSON.stringify({ event: "stun listening", host: "::", port })]);
});

test("按来源限流，不影响其他来源，每分钟重置", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  onTestFinished(() => { vi.useRealTimers(); });
  const { port, logs } = await stun({ requestsPerMinute: 3 });
  const peer = await client("127.0.0.1", port);
  for (let i = 0; i < 6; i++) peer.send(request());
  const other = await client("::1", port);
  other.send(request());
  await expect.poll(() => [peer.received.length, other.received.length]).toEqual([3, 1]);
  await sleep(50);
  expect(peer.received).toHaveLength(3);
  expect(logs.slice(1)).toEqual([JSON.stringify({ event: "stun rate limited" })]);

  vi.advanceTimersByTime(60_000);
  peer.send(request());
  await expect.poll(() => peer.received.length).toBe(4);
});

test("来源记满后不回应新来源，已记录的继续服务", async () => {
  const { port } = await stun({ maxSources: 1 });
  const known = await client("127.0.0.1", port);
  known.send(request());
  await expect.poll(() => known.received.length).toBe(1);
  const other = await client("::1", port);
  other.send(request());
  known.send(request());
  await expect.poll(() => known.received.length).toBe(2);
  await sleep(50);
  expect(other.received).toHaveLength(0);
});

test("端口被占用时启动失败，关闭后可以重新监听", async () => {
  const { port, close } = await stun();
  await expect(stun({ port })).rejects.toThrow(/STUN cannot listen on UDP: .*EADDRINUSE.*TENON_RELAY_STUN_PORT/);
  await close();
  expect((await stun({ port })).port).toBe(port);
});
