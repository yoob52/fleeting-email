import { Hono } from "hono";
import { api } from "./api";
import { receiveEmail } from "./email";
import type { Env } from "./env";
import { handleMcp } from "./mcp";
import { cleanupExpired } from "./service";

const app = new Hono<{ Bindings: Env }>();

app.get("/health", (c) => c.json({ ok: true }));
app.route("/v1", api);
app.all("/mcp", (c) => handleMcp(c.req.raw, c.env));
app.all("*", (c) => c.env.ASSETS.fetch(c.req.raw));

export default {
  fetch: app.fetch,

  async email(message, env) {
    await receiveEmail(message, env);
  },

  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(
      cleanupExpired(env).then((r) => console.log(`cleanup: ${r.mailboxes} mailboxes, ${r.messages} messages`)),
    );
  },
} satisfies ExportedHandler<Env>;
