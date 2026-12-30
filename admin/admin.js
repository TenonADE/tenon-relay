const el = id => document.getElementById(id);
const labels = { active: "有效", disabled: "已停用", expired: "已到期", exhausted: "额度用尽" };
const GiB = 2 ** 30;
let auth = "", rows = [], selected, changePending = false, cursor = 0;
let issuePolicy;

function element(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

function bytes(value) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let i = 0;
  while (value >= 1024 && i < units.length - 1) { i++; value /= 1024; }
  return value.toLocaleString("zh-CN", { maximumFractionDigits: 2 }) + " " + units[i];
}

function figures(id, metrics) {
  el(id).replaceChildren(...metrics.map(([label, value, hint]) => {
    const node = document.createElement("div");
    node.append(element("small", label), element("b", value), element("small", hint));
    return node;
  }));
}

function showKeys() {
  const search = el("query").value.trim().toLowerCase();
  const selectedRows = rows.filter(key => (key.name + " #" + key.id).toLowerCase().includes(search));
  const focus = document.activeElement?.dataset.id;
  el("rows").replaceChildren(...selectedRows.map(key => {
    const row = document.createElement("tr");
    function cell(text, label) {
      const td = element("td", text);
      if (label) td.dataset.label = label;
      row.append(td);
      return td;
    }
    cell(key.name).append(element("small", "#" + key.id));
    const state = element("span", labels[key.state]);
    state.className = key.state;
    cell("").append(state);
    cell(key.online + " / " + key.computers, "在线 / 登记电脑");
    cell(key.connections, "中继连接");
    cell(bytes(key.speed) + "/s", "当前速率");
    cell(bytes(key.used), "本月用量").append(element("small", key.monthly ? "上限 " + bytes(key.monthly) : "不限"));
    cell(key.failures, "今日失败");
    const edit = element("button", "管理");
    edit.dataset.id = String(key.id);
    edit.setAttribute("aria-label", "管理 " + key.name);
    edit.onclick = () => editKey(key);
    cell("").append(edit);
    return row;
  }));
  if (focus) el("rows").querySelector('[data-id="' + focus + '"]')?.focus({ preventScroll: true });
  el("empty").hidden = selectedRows.length > 0;
  el("empty").textContent = rows.length ? "没有匹配的密钥" : "还没有密钥。可以给团队共用一把，也可以按人签发。";
}

function logout() {
  cursor++;
  auth = ""; rows = []; selected = undefined;
  el("view").hidden = el("logout").hidden = true;
  el("login").hidden = false;
  el("rows").replaceChildren();
  el("edit").close(); el("created").close();
  el("token").value = el("secret").value = el("query").value = "";
}

async function api(path, body) {
  const response = await fetch("./api/keys" + path, {
    method: body ? "POST" : "GET", cache: "no-store",
    headers: { Authorization: "Bearer " + auth, "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  });
  if (response.status === 401 || response.status === 429) {
    logout();
    el("loginError").textContent = response.status === 429
      ? "登录失败次数过多，请稍等一分钟再试。" : "管理员令牌无效，请重新输入。";
    throw new Error("登录失败");
  }
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

async function refresh() {
  const version = ++cursor;
  try {
    const { keys, ordinary, autoIssue } = await api("");
    if (cursor !== version) return;
    issuePolicy = autoIssue;
    el("auto").setAttribute("aria-checked", String(autoIssue.enabled));
    el("auto").textContent = autoIssue.enabled ? "已开启" : "已关闭";
    el("autoUsage").textContent = "已签发 " + autoIssue.count + " 把 · 本月 " + bytes(autoIssue.used) +
      (autoIssue.budget ? " / " + bytes(autoIssue.budget) : "") +
      " · 新密钥每月 " + (autoIssue.monthly ? bytes(autoIssue.monthly) : "不限");
    rows = keys;
    const sum = key => keys.reduce((n, row) => n + row[key], 0);
    const valid = keys.filter(key => key.state === "active").length;
    figures("figures", [
      ["已签发密钥", keys.length, valid + " 把可用完整中继"],
      ["登记电脑", sum("computers"), sum("online") + " 台在线"],
      ["完整中继连接", sum("connections"), bytes(sum("speed")) + "/s"],
      ["本月完整中继", bytes(sum("used")), "累计 " + bytes(sum("total"))],
    ]);
    figures("ordinary", [
      ["在线电脑", ordinary.online, "未填写中继密钥"],
      ["当前连接", ordinary.connections, bytes(ordinary.speed) + "/s"],
      ["本月基础中继", bytes(ordinary.used), ordinary.monthly ? "上限 " + bytes(ordinary.monthly) : "不限"],
      ["今日建连失败", ordinary.failures, "累计流量 " + bytes(ordinary.total)],
    ]);
    showKeys();
    el("login").hidden = true;
    el("view").hidden = el("logout").hidden = false;
    el("stamp").textContent = "更新于 " + new Date().toLocaleTimeString("zh-CN") + " · 每 5 秒刷新";
    el("alert").textContent = "";
  } catch {
    if (cursor === version) el(el("login").hidden ? "alert" : "loginError").textContent = "未能读取最新统计，请检查中继服务。";
  }
}

function editKey(key) {
  selected = key;
  el("editor").reset();
  el("heading").textContent = key ? "管理密钥 #" + key.id : "签发密钥";
  el("name").value = key?.name ?? "";
  el("name").readOnly = Boolean(key);
  el("info").textContent = key ? "累计使用 " + bytes(key.total) + " · 签发于 " + new Date(key.created).toLocaleDateString()
    : "使用同一把密钥的电脑共享额度。";
  el("advanced").open = Boolean(key);
  el("manage").hidden = !key;
  el("toggle").textContent = key?.enabled ? "停用" : "恢复";
  el("submit").textContent = key ? "保存设置" : "签发";
  if (key?.monthly) el("quota").value = (key.monthly / GiB).toFixed(3);
  if (key?.expires) {
    const date = new Date(key.expires);
    el("expires").value = new Date(date.getTime()-date.getTimezoneOffset()*60000).toISOString().slice(0,16);
  }
  el("editError").textContent = "";
  el("edit").showModal();
}

async function save(action) {
  if (changePending) return;
  const state = auth;
  changePending = true;
  const controls = el("editor").querySelectorAll("button");
  controls.forEach(node => node.disabled = true);
  try {
    const body = action === "policy" || !action ? {
      name: el("name").value.trim(),
      monthly: el("quota").value ? Math.round(Number(el("quota").value)*GiB) : null,
      expires: el("expires").value ? new Date(el("expires").value).getTime() : null,
    } : {};
    const result = await api(selected ? "/" + selected.id + "/" + action : "", body);
    if (auth !== state) return;
    el("edit").close();
    if (result.token) {
      el("token").value = result.token;
      el("copy").textContent = "复制密钥";
      el("created").showModal();
    }
    await refresh();
  } catch (err) {
    el("editError").textContent = err.message;
  } finally {
    changePending = false;
    controls.forEach(node => node.disabled = false);
  }
}

el("signIn").onsubmit = async event => {
  event.preventDefault();
  auth = el("secret").value.trim();
  el("secret").value = "";
  el("loginError").textContent = "";
  await refresh();
};
el("logout").onclick = logout;
async function updateIssuance(enabled, monthly) {
  if (changePending) return;
  changePending = true;
  try {
    await api("/auto-issue", { enabled, monthly });
    await refresh();
  } catch (err) {
    el("alert").textContent = err.message;
  } finally { changePending = false; }
}
el("auto").onclick = () => {
  if (!issuePolicy.enabled && !confirm("所有新接入的电脑都能领取完整中继密钥，会占用服务器流量。确认开启？")) return;
  updateIssuance(!issuePolicy.enabled, issuePolicy.monthly);
};
el("autoLimit").onclick = () => {
  const value = prompt("仅影响接下来自动签发的密钥。每月额度（GiB），留空不限。", issuePolicy.monthly ? String(issuePolicy.monthly / GiB) : "");
  if (value === null) return;
  const monthly = value.trim() ? Math.round(Number(value) * GiB) : null;
  if (monthly !== null && (!Number.isSafeInteger(monthly) || monthly <= 0)) {
    el("alert").textContent = "请输入大于 0 的月额度，留空不限。";
    return;
  }
  updateIssuance(issuePolicy.enabled, monthly);
};
el("add").onclick = () => editKey(null);
el("query").oninput = showKeys;
el("editor").onsubmit = event => { event.preventDefault(); save(selected ? "policy" : ""); };
el("edit").oncancel = event => { if (changePending) event.preventDefault(); };
el("cancel").onclick = () => el("edit").close();
el("toggle").onclick = () => {
  if (!selected.enabled || confirm("该密钥下的完整中继将停止。确认停用？")) save(selected.enabled ? "disable" : "enable");
};
el("rotate").onclick = () => {
  if (confirm("旧密钥会立即失效，已用流量保留。确认换发？")) save("rotate");
};
el("created").onclose = () => { el("token").value = ""; };
el("done").onclick = () => el("created").close();
el("copy").onclick = async () => {
  try { await navigator.clipboard.writeText(el("token").value); el("copy").textContent = "已复制"; }
  catch { el("token").select(); el("copy").textContent = "已选中，请手动复制"; }
};
setInterval(() => { if (auth && !document.hidden && !changePending) refresh(); }, 5000);
