import { createExecutionContext, createScheduledController, env, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { KEY, OTHER_KEY, call, createBox, deliver } from "./helpers";

describe("config and health", () => {
  it("exposes public config", async () => {
    const res = await call("/v1/config");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ domains: ["mail.test", "alt.test"], default_ttl_hours: 24, max_ttl_hours: 72 });
    expect((await call("/health")).status).toBe(200);
  });
});

describe("mailboxes", () => {
  it("creates a random mailbox on a configured domain", async () => {
    const box = await createBox(KEY, { domain: "alt.test", ttl_hours: 1 });
    expect(box.address).toMatch(/^[a-z]+\.[a-z0-9]{4}@alt\.test$/);
    expect(box.token).toMatch(/^fm_/);
    const ttl = Date.parse(box.expires_at) - Date.now();
    expect(ttl).toBeGreaterThan(3500_000);
    expect(ttl).toBeLessThanOrEqual(3600_000);
  });

  it("rejects unknown domains and out-of-range ttl", async () => {
    expect((await call("/v1/mailboxes", { token: KEY, body: { domain: "evil.test" } })).status).toBe(400);
    expect((await call("/v1/mailboxes", { token: KEY, body: { ttl_hours: 500 } })).status).toBe(400);
  });

  it("lists only mailboxes owned by the API key", async () => {
    const mine = await createBox(KEY);
    const theirs = await createBox(OTHER_KEY);
    const res = await call("/v1/mailboxes", { token: KEY });
    const { mailboxes } = (await res.json()) as { mailboxes: { id: string }[] };
    const ids = mailboxes.map((m) => m.id);
    expect(ids).toContain(mine.id);
    expect(ids).not.toContain(theirs.id);
    expect((await call(`/v1/mailboxes/${theirs.id}`, { token: KEY })).status).toBe(404);
  });

  it("requires an API key to list mailboxes", async () => {
    expect((await call("/v1/mailboxes")).status).toBe(401);
    expect((await call("/v1/mailboxes", { token: "wrong" })).status).toBe(401);
  });

  it("lets the web UI create a mailbox and use its token", async () => {
    const box = await createBox(null);
    const res = await call(`/v1/mailboxes/${box.id}`, { token: box.token });
    expect(await res.json()).toMatchObject({ id: box.id, source: "web", message_count: 0 });
    expect((await call(`/v1/mailboxes/${box.id}`)).status).toBe(401);
    expect((await call(`/v1/mailboxes/${box.id}`, { token: "fm_wrong" })).status).toBe(404);
  });

  it("deletes a mailbox with its messages", async () => {
    const box = await createBox();
    await deliver({ to: box.address, text: "hi" });
    expect((await call(`/v1/mailboxes/${box.id}`, { token: KEY, method: "DELETE" })).status).toBe(200);
    expect((await call(`/v1/mailboxes/${box.id}`, { token: KEY })).status).toBe(404);
    const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE mailbox_id = ?").bind(box.id).first<{ n: number }>();
    expect(left!.n).toBe(0);
  });
});

describe("site password", () => {
  it("is required for keyless creation when configured", async () => {
    const original = env.SITE_PASSWORD;
    env.SITE_PASSWORD = "s3cret";
    try {
      expect((await call("/v1/mailboxes", { body: {} })).status).toBe(401);
      expect((await call("/v1/mailboxes", { body: {}, headers: { "X-Site-Password": "s3cret" } })).status).toBe(201);
      expect((await call("/v1/mailboxes", { token: KEY, body: {} })).status).toBe(201);
    } finally {
      env.SITE_PASSWORD = original;
    }
  });
});

describe("receiving and reading mail", () => {
  it("stores parsed mail and extracts the OTP", async () => {
    const box = await createBox();
    const { id, rejected } = await deliver({
      to: box.address.toUpperCase(),
      from: "Linear <login@linear.test>",
      subject: "Your login code",
      text: "Use 482916 to sign in.",
      html: "<p>Use <b>482916</b> to sign in.</p>",
    });
    expect(rejected).toBeNull();

    const list = (await (await call(`/v1/mailboxes/${box.id}/messages`, { token: KEY })).json()) as any;
    expect(list.messages).toHaveLength(1);
    expect(list.messages[0]).toMatchObject({ id, subject: "Your login code", otp: "482916", read: false, from: { address: "login@linear.test", name: "Linear" } });

    const msg = (await (await call(`/v1/messages/${id}`, { token: box.token })).json()) as any;
    expect(msg.text).toContain("482916");
    expect(msg.html).toContain("<b>482916</b>");
    expect(msg.read).toBe(true);

    const raw = await call(`/v1/messages/${id}/raw`, { token: KEY });
    expect(await raw.text()).toContain("Subject: Your login code");
    expect((await call(`/v1/messages/${id}`, { token: OTHER_KEY })).status).toBe(404);
  });

  it("falls back to text derived from HTML", async () => {
    const box = await createBox();
    const { id } = await deliver({ to: box.address, html: "<div>Hello&nbsp;<b>there</b></div><style>p{}</style>" });
    const msg = (await (await call(`/v1/messages/${id}`, { token: KEY })).json()) as any;
    expect(msg.text).toBe("Hello there");
  });

  it("rejects mail for unknown, foreign or expired mailboxes", async () => {
    expect((await deliver({ to: "nobody@mail.test", text: "x" })).rejected).toBe("Mailbox does not exist");
    expect((await deliver({ to: "x@other.test", text: "x" })).rejected).toBe("Unknown domain");
    const box = await createBox();
    await env.DB.prepare("UPDATE mailboxes SET expires_at = ? WHERE id = ?").bind(Date.now() - 1, box.id).run();
    expect((await deliver({ to: box.address, text: "x" })).rejected).toBe("Mailbox does not exist");
  });

  it("filters messages and deletes one", async () => {
    const box = await createBox();
    await deliver({ to: box.address, from: "a@one.test", subject: "Welcome", text: "hi" });
    const { id } = await deliver({ to: box.address, from: "b@two.test", subject: "Code inside", text: "code 1234" });
    const filtered = (await (await call(`/v1/mailboxes/${box.id}/messages?from=two.test`, { token: KEY })).json()) as any;
    expect(filtered.messages.map((m: any) => m.id)).toEqual([id]);
    const bySubject = (await (await call(`/v1/mailboxes/${box.id}/messages?subject_contains=welcome`, { token: KEY })).json()) as any;
    expect(bySubject.messages).toHaveLength(1);
    expect((await call(`/v1/messages/${id}`, { token: KEY, method: "DELETE" })).status).toBe(200);
    const after = (await (await call(`/v1/mailboxes/${box.id}/messages`, { token: KEY })).json()) as any;
    expect(after.messages).toHaveLength(1);
  });
});

describe("wait", () => {
  it("returns an unread message that already arrived", async () => {
    const box = await createBox();
    const { id } = await deliver({ to: box.address, subject: "Ready", text: "code 555111" });
    const res = (await (await call(`/v1/mailboxes/${box.id}/wait`, { token: KEY, body: { timeout_seconds: 1 } })).json()) as any;
    expect(res).toMatchObject({ timed_out: false, message: { id, otp: "555111", read: true } });
    const again = (await (await call(`/v1/mailboxes/${box.id}/wait`, { token: KEY, body: { timeout_seconds: 0 } })).json()) as any;
    expect(again).toEqual({ message: null, timed_out: true });
  });

  it("waits for mail that arrives later", async () => {
    const box = await createBox();
    const pending = call(`/v1/mailboxes/${box.id}/wait`, { token: KEY, body: { timeout_seconds: 10, from: "acme" } });
    await new Promise((r) => setTimeout(r, 300));
    const { id } = await deliver({ to: box.address, text: "late arrival" });
    const res = (await (await pending).json()) as any;
    expect(res.message?.id).toBe(id);
  });
});

describe("cleanup cron", () => {
  it("removes expired mailboxes and their messages", async () => {
    const live = await createBox();
    const old = await createBox();
    await deliver({ to: old.address, text: "bye" });
    await env.DB.prepare("UPDATE mailboxes SET expires_at = ? WHERE id = ?").bind(Date.now() - 1000, old.id).run();

    const ctx = createExecutionContext();
    await worker.scheduled!(createScheduledController({ cron: "*/30 * * * *" }), env, ctx);
    await waitOnExecutionContext(ctx);

    const rows = await env.DB.prepare("SELECT id FROM mailboxes WHERE id IN (?, ?)").bind(live.id, old.id).all<{ id: string }>();
    expect(rows.results.map((r) => r.id)).toEqual([live.id]);
    const msgs = await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE mailbox_id = ?").bind(old.id).first<{ n: number }>();
    expect(msgs!.n).toBe(0);
  });
});
