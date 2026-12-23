import { generateKeyPair, MAX_FRAME_BYTES, PairingOffer, SecureChannel, type BinaryTransport } from "@tenonade/protocol/connection";
import { expect, test, vi } from "vitest";
import { WebSocket } from "ws";
import { pair, relay } from "./helpers.js";

function transport(ws: WebSocket): BinaryTransport {
  return {
    send(bytes) { ws.send(bytes); },
    onMessage(receive) {
      ws.on("message", receive);
      return () => ws.off("message", receive);
    },
  };
}

test("经 relay 完成 Noise 配对和双向收发，relay 只见到密文", async () => {
  const { port } = await relay();
  const { phone, daemon } = await pair(port);
  // relay 转发的每条消息都经过它那一侧的 send。
  const sent = vi.spyOn(WebSocket.prototype, "send");

  const hostKeys = generateKeyPair();
  const phoneKeys = generateKeyPair();
  const offer = new PairingOffer({ deviceId: "secret-device", publicKey: hostKeys.publicKey, addresses: ["127.0.0.1:1"] });
  const toHost = [Buffer.from("plaintext from phone"), Buffer.alloc(MAX_FRAME_BYTES, "phone frame ")];
  const toPhone = [Buffer.from("plaintext from host"), Buffer.alloc(MAX_FRAME_BYTES, "host frame ")];
  const hostGot: Uint8Array[] = [];
  const phoneGot: Uint8Array[] = [];
  let remembered: Uint8Array | undefined;

  const host = new SecureChannel(transport(daemon.ws), {
    role: "host", deviceId: "secret-device", name: "secret-host", staticSecretKey: hostKeys.secretKey,
    pairing: { current: () => offer, remember: peer => { remembered = peer.publicKey; return true; } },
    isTrusted: () => false,
    onReady() { for (const frame of toPhone) host.sendFrame(frame); },
    onFrame: frame => { hostGot.push(frame); },
    onError: error => { throw error; },
  });
  const guest = new SecureChannel(transport(phone.ws), {
    role: "client", clientId: "secret-client", name: "secret-phone", staticSecretKey: phoneKeys.secretKey,
    pairingLink: offer.link,
    onReady() { for (const frame of toHost) guest.sendFrame(frame); },
    onFrame: frame => { phoneGot.push(frame); },
    onError: error => { throw error; },
  });
  host.start();
  guest.start();
  await expect.poll(() => [hostGot.length, phoneGot.length]).toEqual([2, 2]);

  expect(remembered).toEqual(phoneKeys.publicKey);
  toHost.forEach((frame, i) => expect(frame.equals(hostGot[i]!)).toBe(true));
  toPhone.forEach((frame, i) => expect(frame.equals(phoneGot[i]!)).toBe(true));

  const relayed = sent.mock.calls.flatMap(([bytes], i) =>
    sent.mock.contexts[i] === phone.ws || sent.mock.contexts[i] === daemon.ws ? [] : [bytes as Buffer]);
  sent.mockRestore();
  expect(relayed).toHaveLength(6); // 两条握手消息和四帧
  const seen = Buffer.concat(relayed);
  for (const text of ["plaintext", "phone frame", "host frame", "secret-device", "secret-host", "secret-client", "secret-phone"]) {
    expect(seen.includes(text)).toBe(false);
  }
  expect(seen.includes(Buffer.from(phoneKeys.publicKey))).toBe(false);
  // 确认检查对象不是空数据：明文长度都包含在内。
  expect(seen.length).toBeGreaterThan(2 * MAX_FRAME_BYTES);
});
