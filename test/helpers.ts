import { env, SELF } from "cloudflare:test";
import { receiveEmail } from "../src/email";

export const KEY = "test_key_one";
export const OTHER_KEY = "test_key_two";

export const ADMIN = { username: "admin", password: "admin-pass-123" };
const ORIGIN = "https://fleeting.test";

export function call(
  path: string,
  init: { method?: string; token?: string; cookie?: string; body?: unknown; headers?: Record<string, string> } = {},
) {
  const headers: Record<string, string> = { ...init.headers };
  if (init.token) headers.Authorization = `Bearer ${init.token}`;
  if (init.cookie) {
    headers.Cookie = init.cookie;
    headers.Origin ??= ORIGIN;
  }
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  return SELF.fetch(ORIGIN + path, {
    method: init.method || (init.body !== undefined ? "POST" : "GET"),
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
}

export async function createBox(token: string = KEY, body: unknown = {}) {
  const res = await call("/v1/mailboxes", { token, body });
  if (res.status !== 201) throw new Error(`create failed: ${res.status} ${await res.text()}`);
  return (await res.json()) as { id: string; address: string; owner: string | null; expires_at: string | null; permanent: boolean };
}

/** Signs in and returns the session cookie to pass as `cookie`. */
export async function login(username: string, password: string) {
  const res = await call("/v1/auth/login", { body: { username, password } });
  if (res.status !== 200) throw new Error(`login failed: ${res.status} ${await res.text()}`);
  return res.headers.get("Set-Cookie")!.split(";")[0];
}

export async function createUser(adminCookie: string, username: string, password = "initial-pass-1") {
  const res = await call("/v1/admin/users", { cookie: adminCookie, body: { username, password } });
  if (res.status !== 201) throw new Error(`create user failed: ${res.status} ${await res.text()}`);
  return (await res.json()) as { id: string; username: string };
}

export function rawEmail(opts: { to: string; from?: string; subject?: string; text?: string; html?: string }) {
  const from = opts.from || "Acme <noreply@acme.test>";
  const headers = [`From: ${from}`, `To: ${opts.to}`, `Subject: ${opts.subject ?? "Hello"}`, "MIME-Version: 1.0"];
  if (opts.html && opts.text) {
    return [
      ...headers,
      'Content-Type: multipart/alternative; boundary="b1"',
      "",
      "--b1",
      "Content-Type: text/plain; charset=utf-8",
      "",
      opts.text,
      "--b1",
      "Content-Type: text/html; charset=utf-8",
      "",
      opts.html,
      "--b1--",
      "",
    ].join("\r\n");
  }
  const type = opts.html ? "text/html" : "text/plain";
  return [...headers, `Content-Type: ${type}; charset=utf-8`, "", opts.html || opts.text || "", ""].join("\r\n");
}

export async function deliver(opts: Parameters<typeof rawEmail>[0]) {
  const raw = rawEmail(opts);
  let rejected: string | null = null;
  const id = await receiveEmail(
    {
      from: "bounce@acme.test",
      to: opts.to,
      raw: new TextEncoder().encode(raw).buffer as ArrayBuffer,
      rawSize: raw.length,
      setReject: (reason) => (rejected = reason),
    },
    env,
  );
  return { id, rejected: rejected as string | null };
}
