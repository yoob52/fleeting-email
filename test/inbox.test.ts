import { createExecutionContext, createScheduledController, env, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { ADMIN, call, createBox, deliver, KEY, login, OTHER_KEY } from "./helpers";

type Summary = { id: string; mailbox_id: string; to: string };
const all = async (init: Parameters<typeof call>[1], query = "") =>
  ((await (await call("/v1/messages" + query, init)).json()) as { messages: Summary[] }).messages;

describe("long-term mailboxes", () => {
  it("never expire and survive cleanup", async () => {
    const res = await call("/v1/mailboxes", { token: KEY, body: { permanent: true, ttl_hours: 1 } });
    expect(res.status).toBe(201);
    const box = (await res.json()) as { id: string; expires_at: string | null; permanent: boolean };
    expect(box).toMatchObject({ expires_at: null, permanent: true });

    const ctx = createExecutionContext();
    await worker.scheduled!(createScheduledController({ cron: "*/30 * * * *" }), env, ctx);
    await waitOnExecutionContext(ctx);

    const listed = ((await (await call("/v1/mailboxes", { token: KEY })).json()) as { mailboxes: typeof box[] }).mailboxes;
    expect(listed.find((b) => b.id === box.id)).toMatchObject({ permanent: true, expires_at: null });
    expect((await createBox(KEY)).permanent).toBe(false);
  });

  it("rejects a non-boolean permanent", async () => {
    expect((await call("/v1/mailboxes", { token: KEY, body: { permanent: "yes" } })).status).toBe(400);
  });
});

describe("all-mail inbox", () => {
  it("lists mail from every mailbox the user owns, newest first", async () => {
    const a = await createBox(KEY);
    const b = await createBox(KEY);
    const other = await createBox(OTHER_KEY);
    const first = await deliver({ to: a.address, text: "one" });
    const second = await deliver({ to: b.address, text: "two" });
    const foreign = await deliver({ to: other.address, text: "not yours" });

    const mine = await all({ token: KEY });
    const ids = mine.map((m) => m.id);
    expect(ids).toEqual(expect.arrayContaining([first.id, second.id]));
    expect(ids).not.toContain(foreign.id);
    expect(ids.indexOf(second.id!)).toBeLessThan(ids.indexOf(first.id!));
    expect(mine.find((m) => m.id === second.id)).toMatchObject({ mailbox_id: b.id, to: b.address });

    const scoped = await all({ token: KEY }, `?mailbox_id=${a.id}`);
    expect(scoped.map((m) => m.id)).toEqual([first.id]);
    expect((await call(`/v1/messages?mailbox_id=${other.id}`, { token: KEY })).status).toBe(404);

    const admin = await login(ADMIN.username, ADMIN.password);
    expect((await all({ cookie: admin }, "?limit=100")).map((m) => m.id)).toEqual(expect.arrayContaining([first.id, foreign.id]));
  });

  it("skips expired mailboxes and requires auth", async () => {
    const box = await createBox(KEY);
    const { id } = await deliver({ to: box.address, text: "old" });
    await env.DB.prepare("UPDATE mailboxes SET expires_at = ? WHERE id = ?").bind(Date.now() - 1000, box.id).run();
    expect((await all({ token: KEY })).map((m) => m.id)).not.toContain(id);
    expect((await call("/v1/messages")).status).toBe(401);
  });
});
