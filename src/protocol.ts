// 格式和用法见 docs/protocol.md，改动时两处一起改。
export const PROTOCOL = "tenon-relay.v1";

/** 1 MiB 帧加密后的长度，即 protocol 的 protectedRecordByteLength(MAX_FRAME_BYTES)，由测试核对。 */
export const MAX_MESSAGE_BYTES = 1_050_112;

export const CloseCode = {
  ShuttingDown: 1001,
  BinaryOnly: 1003,
  Unauthorized: 4401,
  RouteDenied: 4403,
  HostOffline: 4404,
  UnsupportedVersion: 4406,
  HostTimeout: 4408,
  Replaced: 4409,
  InvalidConnectionId: 4410,
  PeerClosed: 4411,
  RouteFull: 4430,
} as const;

/** relay 在控制连接上发给主机的消息。 */
export type ControlMessage =
  | { type: "registered" }
  | { type: "publicAddress"; address: string }
  | { type: "incoming"; connectionId: string };
