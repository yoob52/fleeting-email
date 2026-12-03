import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { getConfig, type Env } from "./env";
import * as svc from "./service";
import { HttpError, timingSafeEqual } from "./util";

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

api.use("*", cors({ origin: "*", allowHeaders: ["Authorization", "Content-Type", "X-Site-Password"], maxAge: 86400 }));

api.use("*", async (c, next) => {
  c.set("principal", await svc.resolvePrincipal(c.env, c.req.header("Authorization")));
  await next();
});

api.get("/config", (c) => {
  const config = getConfig(c.env);
  return c.json({
    domains: config.domains,
    default_ttl_hours: config.defaultTtlHours,
    max_ttl_hours: config.maxTtlHours,
    password_required: Boolean(c.env.SITE_PASSWORD),
    api_enabled: Boolean((c.env.API_KEYS || "").trim()),
  });
});

api.post("/mailboxes", async (c) => {
  const principal = c.get("principal");
  const isKey = principal?.kind === "key";
  if (!isKey && c.env.SITE_PASSWORD) {
    const given = c.req.header("X-Site-Password") || "";
    if (!timingSafeEqual(given, c.env.SITE_PASSWORD)) throw new HttpError(401, "password_required", "Site password is missing or wrong");
  }
  const input = await body<svc.CreateMailboxInput>(c);
  return c.json(await svc.createMailbox(c.env, principal, input, isKey ? "api" : "web"), 201);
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
