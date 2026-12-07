import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { getConfig, type Env } from "./env";
import * as auth from "./auth";
import * as svc from "./service";
import { HttpError } from "./util";

type AppEnv = { Bindings: Env; Variables: { principal: svc.Principal | null } };

async function body<T>(c: Context<AppEnv>): Promise<T> {
  const text = await c.req.text();
  if (!text) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new HttpError(400, "invalid_json", "Request body must be JSON");
  }
}

export const api = new Hono<AppEnv>();

api.use("*", cors({ origin: "*", allowHeaders: ["Authorization", "Content-Type"], maxAge: 86400 }));

api.use("*", async (c, next) => {
  const principal = await auth.resolvePrincipal(c.env, c.req.raw);
  // Browser writes (anything not using an API key) must be same-origin, so other sites can neither act
  // on a signed-in browser nor sign it into another account. Cookie writes must also send Origin.
  if (!c.req.header("Authorization") && !["GET", "HEAD", "OPTIONS"].includes(c.req.method)) {
    const origin = c.req.header("Origin");
    const sameOrigin = origin ? URL.canParse(origin) && new URL(origin).host === new URL(c.req.url).host : principal?.via !== "session";
    if (!sameOrigin) throw new HttpError(403, "bad_origin", "Cross-origin request rejected");
  }
  c.set("principal", principal);
  await next();
});

function sessionCookie(c: Context<AppEnv>, token: string, maxAge: number) {
  const secure = new URL(c.req.url).protocol === "https:" ? "; Secure" : "";
  return `${auth.SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

api.post("/auth/login", async (c) => {
  const input = await body<{ username?: string; password?: string }>(c);
  const { token, user } = await auth.login(c.env, input.username ?? "", input.password ?? "", c.req.header("CF-Connecting-IP") ?? "");
  c.header("Set-Cookie", sessionCookie(c, token, auth.SESSION_TTL_MS / 1000));
  return c.json({ user });
});

api.post("/auth/logout", async (c) => {
  await auth.logout(c.env, c.get("principal"));
  c.header("Set-Cookie", sessionCookie(c, "", 0));
  return c.json({ ok: true });
});

api.get("/auth/me", (c) => c.json({ user: auth.userView(auth.requireAuth(c.get("principal"))) }));

api.post("/auth/password", async (c) => {
  const input = await body<{ current_password?: string; new_password?: string }>(c);
  return c.json(await auth.changePassword(c.env, auth.requireAuth(c.get("principal")), input.current_password ?? "", input.new_password ?? ""));
});

// API keys are managed from a signed-in browser only, so a leaked key cannot mint replacements for itself.
const keyOwner = (c: Context<AppEnv>) => {
  const p = auth.requireAuth(c.get("principal"));
  if (p.via !== "session") throw new HttpError(403, "session_required", "Manage API keys from the web UI");
  return p;
};
api.get("/keys", async (c) => c.json({ keys: await auth.listKeys(c.env, keyOwner(c)) }));
api.post("/keys", async (c) => {
  const input = await body<{ name?: string }>(c);
  return c.json(await auth.createKey(c.env, keyOwner(c), input.name), 201);
});
api.delete("/keys/:id", async (c) => c.json(await auth.deleteKey(c.env, keyOwner(c), c.req.param("id"))));

api.get("/admin/users", async (c) => {
  auth.requireAdmin(c.get("principal"));
  return c.json({ users: await auth.listUsers(c.env) });
});
api.post("/admin/users", async (c) => {
  auth.requireAdmin(c.get("principal"));
  return c.json(await auth.createUser(c.env, await body(c)), 201);
});
api.patch("/admin/users/:id", async (c) => {
  auth.requireAdmin(c.get("principal"));
  return c.json(await auth.updateUser(c.env, c.req.param("id"), await body(c)));
});
api.delete("/admin/users/:id", async (c) => {
  auth.requireAdmin(c.get("principal"));
  return c.json(await auth.deleteUser(c.env, c.req.param("id")));
});

api.get("/config", (c) => {
  const config = getConfig(c.env);
  return c.json({
    domains: config.domains,
    default_ttl_hours: config.defaultTtlHours,
    max_ttl_hours: config.maxTtlHours,
    admin_configured: auth.adminConfigured(c.env),
  });
});

api.get("/settings", async (c) => c.json(await svc.getSettings(c.env, c.get("principal"))));
api.put("/settings", async (c) => {
  const input = await body<{ mailbox_prefix?: string | null }>(c);
  return c.json(await svc.updateSettings(c.env, c.get("principal"), input));
});

api.post("/mailboxes", async (c) => {
  const input = await body<svc.CreateMailboxInput>(c);
  return c.json(await svc.createMailbox(c.env, c.get("principal"), input), 201);
});

api.get("/mailboxes", async (c) => c.json({ mailboxes: await svc.listMailboxes(c.env, c.get("principal")) }));

api.get("/mailboxes/:id", async (c) => c.json(await svc.getMailbox(c.env, c.get("principal"), c.req.param("id"))));

api.delete("/mailboxes/:id", async (c) => c.json(await svc.deleteMailbox(c.env, c.get("principal"), c.req.param("id"))));

api.get("/mailboxes/:id/messages", async (c) => {
  const q = c.req.query();
  const messages = await svc.listMessages(
    c.env,
    c.get("principal"),
    c.req.param("id"),
    { from: q.from, subject_contains: q.subject_contains, since: q.since, unread_only: q.unread_only === "true" },
    Number(q.limit) || 50,
  );
  return c.json({ messages });
});

api.post("/mailboxes/:id/wait", async (c) => {
  const input = await body<svc.WaitInput>(c);
  return c.json(await svc.waitForMessage(c.env, c.get("principal"), c.req.param("id"), input));
});

api.get("/messages", async (c) => {
  const q = c.req.query();
  const messages = await svc.listAllMessages(
    c.env,
    c.get("principal"),
    { mailbox_id: q.mailbox_id, from: q.from, subject_contains: q.subject_contains, since: q.since, unread_only: q.unread_only === "true" },
    Number(q.limit) || 50,
  );
  return c.json({ messages });
});

api.get("/messages/:id", async (c) => c.json(await svc.getMessage(c.env, c.get("principal"), c.req.param("id"))));

api.get("/messages/:id/raw", async (c) => {
  const raw = await svc.getRawMessage(c.env, c.get("principal"), c.req.param("id"));
  return c.text(raw, 200, { "Content-Type": "message/rfc822; charset=utf-8" });
});

api.delete("/messages/:id", async (c) => c.json(await svc.deleteMessage(c.env, c.get("principal"), c.req.param("id"))));

api.notFound((c) => c.json({ error: { code: "not_found", message: "Unknown endpoint" } }, 404));

api.onError((err, c) => {
  if (err instanceof HttpError) {
    return c.json({ error: { code: err.code, message: err.message } }, err.status as 400);
  }
  console.error(err);
  return c.json({ error: { code: "internal_error", message: "Internal error" } }, 500);
});
