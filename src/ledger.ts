import { createHash, hkdfSync, randomBytes } from "node:crypto";
import { deriveRouteId } from "./route-auth.js";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { RelayControlMessage } from "./generated/relay.js";

export type Registration = Extract<RelayControlMessage, { type: "registered" }>;
export const digest = (value: string) => createHash("sha256").update(value).digest("hex");
type Entry = {
  id: number; name: string; digest: string; enabled: number; monthly: number | null;
  expires: number | null; created: number;
};

export class InputError extends Error {}

function policy(value: unknown, message: string) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new InputError(message);
  return value;
}

const monthlyLimit = (value: unknown) => policy(value, "流量上限要大于 0，留空表示不限制");
const expiry = (value: unknown) => policy(value, "有效期不正确，请重新选择，留空表示长期有效");

/** 单进程使用同一连接串行扣量。0 号只统计普通数据，不登记匿名主机明细。 */
export class Ledger {
  readonly #db: DatabaseSync;
  readonly #charge;
  readonly #fail;
  readonly #recordHost;
  readonly #usage;
  readonly #lookup;
  readonly #automatic = new Set<number>();
  readonly #speeds = new Map<number, { second: number; bytes: number }[]>();

  constructor(file: string, private readonly ordinaryLimit: number | null = null, private readonly now = Date.now,
    private readonly autoBudget: number | null = null) {
    if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.#db = new DatabaseSync(file);
    if (file !== ":memory:") chmodSync(file, 0o600);
    this.#db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      PRAGMA busy_timeout=2000;
      CREATE TABLE IF NOT EXISTS access_keys (
        id INTEGER PRIMARY KEY, name TEXT NOT NULL, digest TEXT NOT NULL UNIQUE,
        created INTEGER NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, monthly INTEGER, expires INTEGER
      ) STRICT;
      CREATE TABLE IF NOT EXISTS computers (
        key_id INTEGER NOT NULL REFERENCES access_keys(id), host TEXT NOT NULL,
        PRIMARY KEY(key_id,host)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS usage (
        key_id INTEGER NOT NULL, month TEXT NOT NULL, bytes INTEGER NOT NULL DEFAULT 0,
        blocked INTEGER, PRIMARY KEY(key_id,month)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS failures (
        key_id INTEGER NOT NULL, day TEXT NOT NULL, count INTEGER NOT NULL,
        PRIMARY KEY(key_id,day)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS issue_policy (
        id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL DEFAULT 0, monthly INTEGER,
        bootstrapped INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      INSERT OR IGNORE INTO issue_policy(id,bootstrapped) SELECT 1, EXISTS(SELECT 1 FROM access_keys);
      CREATE TABLE IF NOT EXISTS enrollments (
        ref TEXT PRIMARY KEY, host TEXT, key_id INTEGER UNIQUE REFERENCES access_keys(id),
        salt BLOB, deadline INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS computers_host ON computers(host);
    `);
    for (const row of this.#db.prepare("SELECT key_id FROM enrollments WHERE ref LIKE 'auto:%'").all()) {
      this.#automatic.add(Number(row.key_id));
    }
    this.#lookup = this.#db.prepare("SELECT * FROM access_keys WHERE digest=?");
    this.#recordHost = this.#db.prepare("INSERT OR IGNORE INTO computers(key_id,host) VALUES(?,?)");
    this.#usage = this.#db.prepare("SELECT bytes,blocked FROM usage WHERE key_id=? AND month=?");
    this.#fail = this.#db.prepare(`INSERT INTO failures(key_id,day,count) VALUES(?,?,1)
      ON CONFLICT(key_id,day) DO UPDATE SET count=count+1`);
    // 一帧要么完整转发，要么完全不扣。余额不够一帧时封存本期，增额后可继续。
    this.#charge = this.#db.prepare(`
      INSERT INTO usage(key_id,month,bytes,blocked) VALUES($id,$month,
        CASE WHEN $cap IS NULL OR $n<=$cap THEN $n ELSE 0 END,
        CASE WHEN $n>$cap THEN $cap END)
      ON CONFLICT(key_id,month) DO UPDATE SET
        bytes=CASE WHEN $cap IS NULL OR (bytes+$n<=$cap AND COALESCE(blocked,0)<$cap)
                   THEN bytes+$n ELSE bytes END,
        blocked=CASE WHEN bytes+$n>$cap OR blocked>=$cap THEN $cap END
      RETURNING bytes,blocked`);
  }

  close() { this.#db.close(); }

  private atomic<T>(work: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  policy() {
    const row = this.#db.prepare("SELECT enabled,monthly FROM issue_policy").get()!;
    return { enabled: Boolean(row.enabled), monthly: row.monthly as number | null };
  }

  setPolicy(enabled: unknown, monthly: unknown) {
    if (typeof enabled !== "boolean") throw new InputError("请选择是否自动签发");
    this.#db.prepare("UPDATE issue_policy SET enabled=?,monthly=?").run(Number(enabled), monthlyLimit(monthly));
    return this.policy();
  }

  /** 仅由管理员在部署机取得。重跑安装器不会发第二份首次接入凭据。 */
  invite(bootstrap: boolean) {
    return this.atomic(() => {
      // 部署时跳过终端输出、改由管理员手动邀请，也标记本实例已初始化。
      const first = this.#db.prepare("UPDATE issue_policy SET bootstrapped=1 WHERE bootstrapped=0").run().changes;
      if (bootstrap && !first) return;
      const code = randomBytes(24).toString("base64url");
      const expires = this.now() + 10 * 60_000;
      this.#db.prepare("DELETE FROM enrollments WHERE ref LIKE 'claim:%' AND deadline<=?").run(this.now());
      this.#db.prepare("INSERT INTO enrollments(ref,deadline) VALUES(?,?)").run("claim:" + digest(code), expires);
      return { code, expires };
    });
  }

  /** 同一路由在首次登记前可重取丢失的回包。只存摘要和临时随机盐，不存可直接使用的密钥。 */
  enroll(secret: string, code: string) {
    const route = deriveRouteId(secret);
    if (!route) return;
    const host = digest(route);
    const ref = code ? "claim:" + digest(code) : "auto:" + host;
    const tokenFor = (salt: Uint8Array) => Buffer.from(hkdfSync("sha256", Buffer.from(secret, "base64url"),
      salt, "tenon-relay/enrollment/v1", 24)).toString("base64url");
    let issued: number | undefined;
    const result = this.atomic(() => {
      const existing = this.#db.prepare("SELECT * FROM enrollments WHERE ref=?").get(ref);
      const now = this.now();
      if (existing && Number(existing.deadline) <= now) return;
      if (existing?.key_id) {
        if (existing.host !== host || !(existing.salt instanceof Uint8Array)) return;
        return tokenFor(existing.salt);
      }
      const policy = this.policy();
      if (code ? !existing : !policy.enabled || this.#db.prepare("SELECT 1 FROM computers WHERE host=?").get(host)) return;
      const salt = randomBytes(32);
      const token = tokenFor(salt);
      const name = (code ? "部署邀请 " : "自动签发 ") + host.slice(0, 8);
      const key = this.#insert(name, code ? null : policy.monthly, null, token);
      if (code) {
        this.#db.prepare("UPDATE enrollments SET host=?,key_id=?,salt=? WHERE ref=?").run(host, key.id, salt, ref);
      } else {
        this.#db.prepare("INSERT INTO enrollments(ref,host,key_id,salt,deadline) VALUES(?,?,?,?,?)")
          .run(ref, host, key.id, salt, now + 10 * 60_000);
        issued = key.id;
      }
      return token;
    });
    if (issued !== undefined) this.#automatic.add(issued);
    return result;
  }

  issue(name: unknown, monthly?: unknown, expires?: unknown) {
    if (typeof name !== "string" || !name.trim() || name.length > 64 || [...name].some(c => c.charCodeAt(0) < 32)) throw new InputError("请填写 1 到 64 个字符的名称");
    return this.#insert(name.trim(), monthlyLimit(monthly), expiry(expires), randomBytes(24).toString("base64url"));
  }

  #insert(name: string, monthly: number | null, expires: number | null, token: string) {
    const result = this.#db.prepare("INSERT INTO access_keys(name,digest,created,monthly,expires) VALUES(?,?,?,?,?)")
      .run(name, digest(token), this.now(), monthly, expires);
    return { id: Number(result.lastInsertRowid), token };
  }

  change(id: number, op: string, body: Record<string, unknown>) {
    const row = this.#db.prepare("SELECT * FROM access_keys WHERE id=?").get(id);
    if (!row) throw new InputError("找不到密钥");
    if (op === "rotate" || op === "disable") this.#db.prepare("UPDATE enrollments SET salt=NULL WHERE key_id=?").run(id);
    if (op === "rotate") {
      const token = randomBytes(24).toString("base64url");
      this.#db.prepare("UPDATE access_keys SET digest=? WHERE id=?").run(digest(token), id);
      return { id, token };
    }
    if (op === "enable" || op === "disable") {
      this.#db.prepare("UPDATE access_keys SET enabled=? WHERE id=?").run(Number(op === "enable"), id);
    } else if (op === "policy" && "monthly" in body && "expires" in body) {
      this.#db.prepare("UPDATE access_keys SET monthly=?, expires=? WHERE id=?").run(monthlyLimit(body.monthly), expiry(body.expires), id);
    } else throw new InputError("不支持的操作");
    return { id };
  }

  status(hash: string | undefined, route?: string): { key: number; cap: number | null; message: Registration } {
    const ordinary = { key: 0, cap: this.ordinaryLimit, message: { type: "registered", tier: "ordinary" } as Registration };
    if (!hash) return ordinary;
    const k = this.#lookup.get(hash) as Entry | undefined;
    if (!k) { ordinary.message.keyStatus = "invalid"; return ordinary; }
    const now = this.now();
    if (!k.enabled || (k.expires !== null && k.expires <= now)) {
      ordinary.message.keyStatus = "disabled";
      return ordinary;
    }
    if (route) {
      this.#recordHost.run(k.id, digest(route));
      this.#db.prepare("UPDATE enrollments SET salt=NULL WHERE key_id=? AND salt IS NOT NULL").run(k.id);
    }
    const message: Registration = { type: "registered", tier: "full", keyStatus: "valid" };
    const budget = this.#automatic.has(k.id) ? this.autoBudget : null;
    if (k.monthly !== null || budget !== null) {
      const date = new Date(now);
      const remaining = Math.min(this.#remaining(k.id, k.monthly, date), this.#remaining(-1, budget, date));
      const exhausted = remaining <= 0;
      message.remainingBytes = remaining;
      message.renewsAt = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
      if (exhausted) return { ...ordinary, key: k.id, message: { ...message, tier: "ordinary", keyStatus: "exhausted" } };
    }
    return { key: k.id, cap: k.monthly, message };
  }

  #remaining(id: number, cap: number | null, date: Date) {
    if (cap === null) return Infinity;
    const row = this.#usage.get(id, date.toISOString().slice(0,7));
    return Number(row?.blocked ?? 0) >= cap ? 0 : Math.max(0, cap - Number(row?.bytes ?? 0));
  }

  ordinaryExhausted() {
    if (this.ordinaryLimit === null) return false;
    const row = this.#usage.get(0, new Date(this.now()).toISOString().slice(0,7));
    return Math.max(Number(row?.blocked ?? 0), Number(row?.bytes ?? 0)) >= this.ordinaryLimit;
  }

  charge(id: number, cap: number | null, bytes: number) {
    const now = this.now();
    const date = new Date(now);
    const debit = (key: number, limit: number | null) =>
      this.#charge.get({ $id: key, $month: date.toISOString().slice(0,7), $n: bytes, $cap: limit })!;
    // -1 单独累计自动签发的流量。手动密钥和基础通道的预算独立。
    const result = this.#automatic.has(id) ? this.atomic(() => {
      if (this.#remaining(id, cap, date) < bytes) { debit(id, cap); return "blocked"; }
      const pool = debit(-1, this.autoBudget);
      if (pool.blocked !== null) return "blocked";
      const charged = debit(id, cap);
      return pool.bytes === this.autoBudget || charged.bytes === cap ? "last" : "sent";
    }) : (() => {
      const row = debit(id, cap);
      return row.blocked !== null ? "blocked" : row.bytes === cap ? "last" : "sent";
    })();
    if (result === "blocked") return result;
    const second = Math.floor(now / 1000);
    const slots = this.#speeds.get(id) ?? [];
    this.#speeds.set(id, slots);
    const index = second % 10;
    if (slots[index]?.second !== second) slots[index] = { second, bytes: 0 };
    slots[index]!.bytes += bytes;
    return result;
  }

  failure(id: number) { this.#fail.run(id, new Date(this.now()).toISOString().slice(0,10)); }

  report() {
    const now = this.now(), day = new Date(now).toISOString().slice(0,10);
    const keys = this.#db.prepare(`SELECT id,name,created,enabled,monthly,expires,
      (SELECT COUNT(*) FROM computers WHERE key_id=k.id) AS computers FROM access_keys k ORDER BY id DESC`).all();
    const total = this.#db.prepare("SELECT COALESCE(SUM(bytes),0) AS bytes FROM usage WHERE key_id=?");
    const failures = this.#db.prepare("SELECT count FROM failures WHERE key_id=? AND day=?");
    const counters = (id: number) => {
      const usage = this.#usage.get(id, day.slice(0,7));
      return {
        used: Number(usage?.bytes ?? 0), total: Number(total.get(id)!.bytes),
        failures: Number(failures.get(id, day)?.count ?? 0),
        speed: Math.round((this.#speeds.get(id) ?? []).reduce((n,s) => n+(s.second>Math.floor(now/1000)-10?s.bytes:0),0)/10),
        blocked: Number(usage?.blocked ?? 0),
      };
    };
    return {
      autoIssue: { ...this.policy(), count: this.#automatic.size, used: counters(-1).used, budget: this.autoBudget },
      ordinary: { ...counters(0), monthly: this.ordinaryLimit },
      keys: keys.map(row => {
        const id = Number(row.id);
        const counts = counters(id);
        const state = !row.enabled ? "disabled" : row.expires && Number(row.expires)<=now ? "expired"
          : row.monthly && Math.max(counts.used, counts.blocked)>=Number(row.monthly) ? "exhausted" : "active";
        const automatic = this.#automatic.has(id);
        const limited = automatic && !this.#remaining(-1, this.autoBudget, new Date(now));
        return { ...row, id, ...counts, automatic, state: state === "active" && limited ? "exhausted" : state };
      }),
    };
  }
}
