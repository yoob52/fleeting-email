import type { Env } from "./env";
import { HttpError, randomString, randomToken, sha256Hex, timingSafeEqual } from "./util";

export const ADMIN_ID = "admin";
export const SESSION_COOKIE = "fm_session";
export const SESSION_TTL_MS = 7 * 24 * 3600_000;
const PBKDF2_ITERATIONS = 100_000;
const USERNAME_RE = /^[a-z0-9][a-z0-9_.-]{1,31}$/;
const MIN_PASSWORD = 8;

export interface Principal {
  role: "admin" | "user";
  userId: string;
  username: string;
  via: "session" | "key";
  sessionId?: string;
}

interface UserRow {
  id: string;
  username: string;
  password_hash: string;
  disabled: number;
  created_at: number;
  last_login_at: number | null;
}

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

async function pbkdf2(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256);
  return new Uint8Array(bits);
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `pbkdf2$${PBKDF2_ITERATIONS}$${b64(salt)}$${b64(await pbkdf2(password, salt, PBKDF2_ITERATIONS))}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, iterations, salt, hash] = stored.split("$");
  if (scheme !== "pbkdf2" || !salt || !hash) return false;
  return timingSafeEqual(b64(await pbkdf2(password, unb64(salt), Number(iterations))), hash);
}

export const adminConfigured = (env: Env) => Boolean(env.ADMIN_USERNAME?.trim() && env.ADMIN_PASSWORD);
const adminName = (env: Env) => (env.ADMIN_USERNAME || "").trim().toLowerCase();

function adminPrincipal(env: Env, via: Principal["via"], sessionId?: string): Principal {
  return { role: "admin", userId: ADMIN_ID, username: adminName(env), via, sessionId };
}

async function principalFor(env: Env, userId: string, via: Principal["via"], sessionId?: string): Promise<Principal | null> {
  if (userId === ADMIN_ID) return adminConfigured(env) ? adminPrincipal(env, via, sessionId) : null;
  const user = await env.DB.prepare("SELECT id, username, disabled FROM users WHERE id = ?").bind(userId).first<UserRow>();
  if (!user || user.disabled) return null;
  return { role: "user", userId: user.id, username: user.username, via, sessionId };
}

function readCookie(header: string | null, name: string): string | null {
  for (const part of (header || "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return null;
}

/** Authenticates a request by `Authorization: Bearer <API key>` or, failing that, the session cookie. */
export async function resolvePrincipal(env: Env, request: Request): Promise<Principal | null> {
  const authorization = request.headers.get("Authorization");
  if (authorization) {
    const match = authorization.match(/^Bearer\s+(\S+)$/i);
    if (!match) return null;
    const key = await env.DB.prepare("SELECT id, user_id, last_used_at FROM api_keys WHERE key_hash = ?")
      .bind(await sha256Hex(match[1]))
      .first<{ id: string; user_id: string; last_used_at: number | null }>();
    if (!key) return null;
    const principal = await principalFor(env, key.user_id, "key");
    const now = Date.now();
    if (principal && (key.last_used_at === null || now - key.last_used_at > 60_000)) {
      await env.DB.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?").bind(now, key.id).run();
    }
    return principal;
  }
  const token = readCookie(request.headers.get("Cookie"), SESSION_COOKIE);
  if (!token) return null;
  const sessionId = await sha256Hex(token);
  const session = await env.DB.prepare("SELECT user_id FROM sessions WHERE id = ? AND expires_at > ?")
    .bind(sessionId, Date.now())
    .first<{ user_id: string }>();
  return session ? principalFor(env, session.user_id, "session", sessionId) : null;
}

export function requireAuth(principal: Principal | null): Principal {
  if (!principal) throw new HttpError(401, "unauthorized", "Sign in or send Authorization: Bearer <API key>");
  return principal;
}

export function requireAdmin(principal: Principal | null): Principal {
  const p = requireAuth(principal);
  if (p.role !== "admin") throw new HttpError(403, "forbidden", "Administrator only");
  if (p.via !== "session") throw new HttpError(403, "session_required", "User management requires a browser session");
  return p;
}

export const userView = (p: Principal) => ({ id: p.userId, username: p.username, role: p.role });

// Per client IP the limit is tight; per account it is looser so one attacker cannot easily lock its owner out.
const LOGIN_MAX_FAILURES = { ip: 10, user: 30 };
const LOGIN_WINDOW_MS = 15 * 60_000;

/** Counts failed logins per username and per client IP; both are locked out for a window after too many. */
async function checkLoginThrottle(env: Env, keys: string[]) {
  const placeholders = keys.map(() => "?").join(", ");
  const { results } = await env.DB.prepare(`SELECT key, failures FROM login_failures WHERE key IN (${placeholders}) AND window_start > ?`)
    .bind(...keys, Date.now() - LOGIN_WINDOW_MS)
    .all<{ key: string; failures: number }>();
  if (results.some((r) => r.failures >= LOGIN_MAX_FAILURES[r.key.startsWith("ip:") ? "ip" : "user"])) throw new HttpError(429, "too_many_attempts", "登录失败次数过多，请 15 分钟后再试");
}

async function recordLoginFailure(env: Env, keys: string[]) {
  const now = Date.now();
  await env.DB.batch(
    keys.map((key) =>
      env.DB.prepare(
        `INSERT INTO login_failures (key, failures, window_start) VALUES (?, 1, ?)
         ON CONFLICT (key) DO UPDATE SET
           failures = CASE WHEN window_start > ? THEN failures + 1 ELSE 1 END,
           window_start = CASE WHEN window_start > ? THEN window_start ELSE excluded.window_start END`,
      ).bind(key, now, now - LOGIN_WINDOW_MS, now - LOGIN_WINDOW_MS),
    ),
  );
}

export async function login(env: Env, username: string, password: string, ip = "") {
  const name = String(username || "").trim().toLowerCase();
  const pass = String(password || "");
  const throttleKeys = ["user:" + name, ...(ip ? ["ip:" + ip] : [])];
  await checkLoginThrottle(env, throttleKeys);
  let userId: string | null = null;
  if (adminConfigured(env) && timingSafeEqual(name, adminName(env))) {
    if (timingSafeEqual(pass, env.ADMIN_PASSWORD!)) userId = ADMIN_ID;
  } else {
    const user = await env.DB.prepare("SELECT * FROM users WHERE username = ?").bind(name).first<UserRow>();
    if (user && !user.disabled && (await verifyPassword(pass, user.password_hash))) {
      userId = user.id;
      await env.DB.prepare("UPDATE users SET last_login_at = ? WHERE id = ?").bind(Date.now(), user.id).run();
    }
  }
  if (!userId) {
    await recordLoginFailure(env, throttleKeys);
    throw new HttpError(401, "invalid_credentials", "用户名或密码不正确");
  }
  await env.DB.prepare("DELETE FROM login_failures WHERE key = ?").bind("user:" + name).run();
  const token = randomToken("fms_", 32);
  const now = Date.now();
  await env.DB.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256Hex(token), userId, now, now + SESSION_TTL_MS)
    .run();
  const principal = (await principalFor(env, userId, "session"))!;
  return { token, user: userView(principal) };
}

export async function logout(env: Env, principal: Principal | null) {
  if (principal?.sessionId) await env.DB.prepare("DELETE FROM sessions WHERE id = ?").bind(principal.sessionId).run();
}

function checkPassword(password: unknown): string {
  const p = String(password ?? "");
  if (p.length < MIN_PASSWORD || p.length > 128) throw new HttpError(400, "invalid_password", `密码长度需为 ${MIN_PASSWORD}–128 位`);
  return p;
}

export async function changePassword(env: Env, principal: Principal, current: string, next: string) {
  if (principal.role === "admin") throw new HttpError(400, "admin_password_managed", "管理员密码由部署环境变量 ADMIN_PASSWORD 设置");
  const user = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(principal.userId).first<UserRow>();
  if (!user || !(await verifyPassword(String(current ?? ""), user.password_hash))) {
    throw new HttpError(400, "invalid_credentials", "当前密码不正确");
  }
  await env.DB.batch([
    env.DB.prepare("UPDATE users SET password_hash = ? WHERE id = ?").bind(await hashPassword(checkPassword(next)), user.id),
    env.DB.prepare("DELETE FROM sessions WHERE user_id = ? AND id != ?").bind(user.id, principal.sessionId ?? ""),
  ]);
  return { updated: true };
}

// --- user administration ---

function adminUserView(row: UserRow & { mailbox_count?: number; key_count?: number }) {
  return {
    id: row.id,
    username: row.username,
    disabled: Boolean(row.disabled),
    created_at: iso(row.created_at),
    last_login_at: iso(row.last_login_at),
    mailbox_count: row.mailbox_count ?? 0,
    key_count: row.key_count ?? 0,
  };
}

export async function listUsers(env: Env) {
  const { results } = await env.DB.prepare(
    `SELECT users.*,
      (SELECT COUNT(*) FROM mailboxes m WHERE m.owner = users.id AND m.expires_at > ?) AS mailbox_count,
      (SELECT COUNT(*) FROM api_keys k WHERE k.user_id = users.id) AS key_count
     FROM users ORDER BY created_at DESC`,
  )
    .bind(Date.now())
    .all<UserRow & { mailbox_count: number; key_count: number }>();
  return results.map(adminUserView);
}

export async function createUser(env: Env, input: { username?: string; password?: string }) {
  const username = String(input.username ?? "").trim().toLowerCase();
  if (!USERNAME_RE.test(username)) throw new HttpError(400, "invalid_username", "用户名需为 2–32 位小写字母、数字或 _ . -");
  if (username === adminName(env)) throw new HttpError(409, "username_taken", "用户名已存在");
  const row: UserRow = {
    id: "u_" + randomString(16),
    username,
    password_hash: await hashPassword(checkPassword(input.password)),
    disabled: 0,
    created_at: Date.now(),
    last_login_at: null,
  };
  const result = await env.DB.prepare(
    "INSERT OR IGNORE INTO users (id, username, password_hash, disabled, created_at) VALUES (?, ?, ?, 0, ?)",
  )
    .bind(row.id, row.username, row.password_hash, row.created_at)
    .run();
  if (!result.meta.changes) throw new HttpError(409, "username_taken", "用户名已存在");
  return adminUserView(row);
}

async function loadUser(env: Env, id: string): Promise<UserRow> {
  const row = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(id).first<UserRow>();
  if (!row) throw new HttpError(404, "user_not_found", "用户不存在");
  return row;
}

export async function updateUser(env: Env, id: string, input: { password?: string; disabled?: boolean }) {
  const row = await loadUser(env, id);
  const statements: D1PreparedStatement[] = [];
  if (input.password !== undefined) {
    row.password_hash = await hashPassword(checkPassword(input.password));
    statements.push(env.DB.prepare("UPDATE users SET password_hash = ? WHERE id = ?").bind(row.password_hash, id));
  }
  if (input.disabled !== undefined) {
    row.disabled = input.disabled ? 1 : 0;
    statements.push(env.DB.prepare("UPDATE users SET disabled = ? WHERE id = ?").bind(row.disabled, id));
  }
  if (!statements.length) throw new HttpError(400, "nothing_to_update", "Provide password or disabled");
  statements.push(env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(id));
  await env.DB.batch(statements);
  return adminUserView(row);
}

export async function deleteUser(env: Env, id: string) {
  await loadUser(env, id);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM messages WHERE mailbox_id IN (SELECT id FROM mailboxes WHERE owner = ?)").bind(id),
    env.DB.prepare("DELETE FROM mailboxes WHERE owner = ?").bind(id),
    env.DB.prepare("DELETE FROM api_keys WHERE user_id = ?").bind(id),
    env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(id),
    env.DB.prepare("DELETE FROM user_settings WHERE user_id = ?").bind(id),
    env.DB.prepare("DELETE FROM users WHERE id = ?").bind(id),
  ]);
  return { deleted: true };
}

// --- API keys ---

interface KeyRow {
  id: string;
  name: string;
  prefix: string;
  created_at: number;
  last_used_at: number | null;
}

const keyView = (k: KeyRow) => ({ id: k.id, name: k.name, prefix: k.prefix, created_at: iso(k.created_at), last_used_at: iso(k.last_used_at) });

export async function listKeys(env: Env, principal: Principal) {
  const { results } = await env.DB.prepare(
    "SELECT id, name, prefix, created_at, last_used_at FROM api_keys WHERE user_id = ? ORDER BY created_at DESC",
  )
    .bind(principal.userId)
    .all<KeyRow>();
  return results.map(keyView);
}

export async function createKey(env: Env, principal: Principal, name: unknown) {
  const label = String(name ?? "").trim().slice(0, 40) || "API Key";
  const key = randomToken("fmk_", 24);
  const row: KeyRow = { id: "k_" + randomString(12), name: label, prefix: key.slice(0, 10), created_at: Date.now(), last_used_at: null };
  await env.DB.prepare("INSERT INTO api_keys (id, user_id, name, key_hash, prefix, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(row.id, principal.userId, row.name, await sha256Hex(key), row.prefix, row.created_at)
    .run();
  return { ...keyView(row), key };
}

export async function deleteKey(env: Env, principal: Principal, id: string) {
  const result = await env.DB.prepare("DELETE FROM api_keys WHERE id = ? AND user_id = ?").bind(id, principal.userId).run();
  if (!result.meta.changes) throw new HttpError(404, "key_not_found", "API Key 不存在");
  return { deleted: true };
}
