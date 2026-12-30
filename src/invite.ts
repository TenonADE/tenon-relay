// 只在部署机上运行。管理员令牌留在容器内，凭据只交给发起命令的终端。
export async function invite(env: NodeJS.ProcessEnv, bootstrap: boolean) {
  const domain = env.TENON_RELAY_DOMAIN ?? "";
  const port = Number(env.TENON_RELAY_ADMIN_PORT || 8790);
  const token = env.TENON_RELAY_ADMIN_TOKEN;
  if (domain.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/i.test(domain)) {
    throw new Error("请先配置 TENON_RELAY_DOMAIN 域名");
  }
  if (!token || token.length < 32 || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("请检查管理端口和管理员凭据");
  }
  const response = await fetch(`http://127.0.0.1:${port}/api/keys/invite`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify(bootstrap ? { bootstrap: true } : {}),
  }).catch(() => { throw new Error("无法连接本机管理服务"); });
  if (bootstrap && response.status === 409) return;
  if (response.status !== 200) throw new Error("签发失败，请检查本机管理服务（HTTP " + response.status + "）");
  const data = await response.json().catch(() => null) as { code?: string; expires?: number } | null;
  if (typeof data?.code !== "string" || !/^[\w-]{32}$/.test(data.code) || !Number.isSafeInteger(data.expires) || data.expires! <= Date.now()) {
    throw new Error("未取得有效接入凭据");
  }
  return "tenon-relay:claim:wss://" + domain.toLowerCase() + "#" + data.code;
}

if (import.meta.main) {
  try {
    const result = await invite(process.env, process.argv[2] === "--bootstrap");
    if (result) {
      console.log("一次性接入凭据（10 分钟有效，请勿公开）");
      console.log("请在被连接的电脑上打开 Tenon 的“设置中继”，选择“粘贴接入凭据或备份”，只粘贴下一行。");
      console.log(result);
    } else console.log("已有初始接入凭据，需要新的凭据请执行 tenon-relay invite。");
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
