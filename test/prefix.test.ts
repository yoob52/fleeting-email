import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { call, createBox, KEY, OTHER_KEY } from "./helpers";

const setPrefix = (token: string, mailbox_prefix: string | null) => call("/v1/settings", { token, method: "PUT", body: { mailbox_prefix } });

describe("chosen mailbox names", () => {
  it("creates the exact address and rejects a taken one", async () => {
    const box = await createBox(KEY, { local_part: "Shop.Signup" });
    expect(box.address).toBe("shop.signup@mail.test");
    for (const token of [KEY, OTHER_KEY]) {
      const res = await call("/v1/mailboxes", { token, body: { local_part: "shop.signup" } });
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("address_taken");
    }
  });

  it("rejects invalid names", async () => {
    for (const local_part of ["-bad", "bad.", "a..b", "x@y", "has space", "a".repeat(33), 42]) {
      const res = await call("/v1/mailboxes", { token: KEY, body: { local_part } });
      expect(res.status).toBe(400);
    }
  });

  it("reuses the address of an expired mailbox", async () => {
    const box = await createBox(KEY, { local_part: "reuse-me" });
    await env.DB.prepare("UPDATE mailboxes SET expires_at = ? WHERE id = ?").bind(Date.now() - 1000, box.id).run();
    const again = await createBox(OTHER_KEY, { local_part: "reuse-me" });
    expect(again.address).toBe(box.address);
    expect(again.id).not.toBe(box.id);
  });
});

describe("fixed prefix setting", () => {
  it("prefixes random and chosen names for that user only", async () => {
    expect(await (await call("/v1/settings", { token: KEY })).json()).toEqual({ mailbox_prefix: null });
    const res = await setPrefix(KEY, " Liu ");
    expect(await res.json()).toEqual({ mailbox_prefix: "liu" });

    expect((await createBox(KEY)).address).toMatch(/^liu\.[a-z]+\.[a-z0-9]{4}@mail\.test$/);
    expect((await createBox(KEY, { local_part: "shop" })).address).toBe("liu.shop@mail.test");
    expect((await createBox(OTHER_KEY)).address).toMatch(/^[a-z]+\.[a-z0-9]{4}@mail\.test$/);
    expect((await createBox(OTHER_KEY, { local_part: "shop" })).address).toBe("shop@mail.test");

    expect((await setPrefix(KEY, "bad..prefix")).status).toBe(400);
    expect((await setPrefix(KEY, "a".repeat(21))).status).toBe(400);
    expect(await (await setPrefix(KEY, null)).json()).toEqual({ mailbox_prefix: null });
    expect((await createBox(KEY)).address).not.toMatch(/^liu\./);
  });

  it("requires authentication", async () => {
    expect((await call("/v1/settings")).status).toBe(401);
    expect((await call("/v1/settings", { method: "PUT", body: { mailbox_prefix: "x" } })).status).toBe(401);
  });
});
