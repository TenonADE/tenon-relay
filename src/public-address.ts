import { lookup } from "node:dns/promises";
import { BlockList } from "node:net";

/** 不是公网单播地址的 IPv4 网段。198.18.0.0/15 也是代理软件 Fake-IP 的常用网段。 */
const notPublic = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) notPublic.addSubnet(network, prefix);

/** 从 Host 请求头得到 relay 的公网 IPv4，得不到时返回 undefined。 */
export async function resolvePublicAddress(host = ""): Promise<string | undefined> {
  try {
    // 主机名本身是 IPv4 时，lookup 原样返回，不查 DNS。
    const { address } = await lookup(new URL(`http://${host}`).hostname, { family: 4 });
    return notPublic.check(address) ? undefined : address;
  } catch {
    return undefined; // Host 缺失、不合法或解析失败。
  }
}
