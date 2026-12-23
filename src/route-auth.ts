/*
 * Copyright (c) 2025-present Mohamed Boudra
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 * 移植自 getpaseo/paseo 的 packages/relay/src/route-auth.ts。
 * Tenon 改动：更换哈希域名前缀，改用 Node 内置 crypto，删除 legacy 路由和请求头解析。
 */
import { createHash } from "node:crypto";

const DOMAIN = "tenon-relay-route/1";
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** 路由 ID 是密钥的哈希，持有密钥才能登记对应的路由。密钥不是规范的 32 字节 base64url 时返回 undefined。 */
export function deriveRouteId(secret: string): string | undefined {
  const bytes = Buffer.from(secret, "base64url");
  if (bytes.length !== 32 || bytes.toString("base64url") !== secret) return undefined;
  const digest = createHash("sha256").update(DOMAIN).update(bytes).digest();
  let id = "rt-";
  let buffer = 0;
  let bits = 0;
  for (const byte of digest) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      id += BASE32[(buffer >>> bits) & 31];
    }
  }
  return id + BASE32[(buffer << (5 - bits)) & 31];
}
