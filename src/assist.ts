import { WebSocket } from "ws";
import { CloseCode } from "./protocol.js";

export const ASSIST_PROTOCOL = "tenon-assist.v1";
export const MAX_SIGNAL_BYTES = 32 * 1024;

export function unexpected(this: WebSocket) {
  this.close(1008, "no pending exchange");
}

/** 独占两条 WebSocket，默认只允许已配对握手，新版信令允许一次邀请握手、加密的 offer 和 answer 各一次。
 *  不解析密文。由两端验证身份和消息类型，第四条发完立即关闭，不能升级为业务连接。 */
export function signal(host: WebSocket, client: WebSocket, timeout: number, pairing = false) {
  host.off("message", unexpected);
  let step = 0;
  const timer = setTimeout(() => finish(CloseCode.HostTimeout), timeout);

  function finish(code: number) {
    if (step < 0) return;
    step = -1;
    clearTimeout(timer);
    host.close(code);
    client.close(code);
  }

  function forward(this: WebSocket, bytes: Buffer, binary: boolean) {
    const fromClient = step % 2 === 0;
    if (step < 0) return;
    if (!binary || (this === client) !== fromClient || !bytes.length ||
        bytes.length > MAX_SIGNAL_BYTES || (step < 2 && bytes.length > 4096) ||
        (step === 0 && (bytes[0] !== 1 || (bytes[1] !== 0 && !(pairing && bytes[1] === 1))))) {
      return finish(1008);
    }
    const to = fromClient ? host : client;
    if (to.readyState !== WebSocket.OPEN) return finish(CloseCode.PeerClosed);
    to.send(bytes, { binary: true });
    if (++step === 4) finish(1000);
  }

  for (const ws of [host, client]) {
    ws.on("message", forward);
    ws.once("close", () => finish(CloseCode.PeerClosed));
    ws.once("error", () => finish(CloseCode.PeerClosed));
  }
}
