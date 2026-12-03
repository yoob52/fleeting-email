import { describe, expect, it } from "vitest";
import { ADMIN, KEY, OTHER_KEY, call, createBox, createUser, deliver, login } from "./helpers";

async function json(res: Response) {
  return (await res.json()) as any;
}

describe("login", () => {
  it("signs the admin in from environment credentials", async () => {
    const res = await call("/v1/auth/login", { body: ADMIN });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ user: { role: "admin", username: "admin" } });
    const cookie = res.headers.get("Set-Cookie")!;
    expect(cookie).toMatch(/^fm_session=fms_/);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Lax/);
    expect(cookie).toMatch(/Secure/);
    const me = await call("/v1/auth/me", { cookie: cookie.split(";")[0] });
    expect(await json(me)).toMatchObject({ user: { role: "admin" } });
  });

  it("rejects wrong credentials and anonymous requests", async () => {
    expect((await call("/v1/auth/login", { body: { username: "admin", password: "nope" } })).status).toBe(401);
    expect((await call("/v1/auth/login", { body: { username: "ghost", password: "whatever1" } })).status).toBe(401);
    expect((await call("/v1/auth/me")).status).toBe(401);
    expect((await call("/v1/auth/me", { cookie: "fm_session=fms_forged" })).status).toBe(401);
  });

  it("has no public registration", async () => {
    for (const path of ["/v1/auth/register", "/v1/register", "/v1/users"]) {
      expect((await call(path, { body: { username: "eve", password: "password123" } })).status).toBe(404);
    }
    expect((await call("/v1/admin/users", { body: { username: "eve", password: "password123" } })).status).toBe(401);
  });

  it("logs out by deleting the session", async () => {
    const cookie = await login(ADMIN.username, ADMIN.password);
    expect((await call("/v1/auth/logout", { cookie, method: "POST" })).status).toBe(200);
    expect((await call("/v1/auth/me", { cookie })).status).toBe(401);
  });

  it("only lets a signed-in browser manage API keys", async () => {
    expect((await call("/v1/keys", { token: KEY, body: {} })).status).toBe(403);
    expect((await call("/v1/keys", { token: KEY })).status).toBe(403);
  });

  it("does not mark a user's mail read when the admin opens it", async () => {
    const box = await createBox(KEY);
    const { id } = await deliver({ to: box.address, text: "hi" });
    const admin = await login(ADMIN.username, ADMIN.password);
    expect((await call(`/v1/messages/${id}`, { cookie: admin })).status).toBe(200);
    const list = (await (await call(`/v1/mailboxes/${box.id}/messages`, { token: KEY })).json()) as any;
    expect(list.messages).toEqual([expect.objectContaining({ id, read: false })]);
  });

  it("keeps user management out of reach of API keys", async () => {
    const admin = await login(ADMIN.username, ADMIN.password);
    const { key } = (await (await call("/v1/keys", { cookie: admin, body: { name: "admin agent" } })).json()) as any;
    expect((await call("/v1/admin/users", { token: key })).status).toBe(403);
    expect((await call("/v1/admin/users", { token: key, body: { username: "mallory", password: "initial-pass-1" } })).status).toBe(403);
  });

  it("rejects cross-site login forms", async () => {
    const res = await call("/v1/auth/login", { body: ADMIN, headers: { Origin: "https://evil.test" } });
    expect(res.status).toBe(403);
    expect(res.headers.get("Set-Cookie")).toBeNull();
  });

  it("locks out an account after repeated failed logins", async () => {
    const admin = await login(ADMIN.username, ADMIN.password);
    await createUser(admin, "lena");
    for (let i = 0; i < 30; i++) {
      expect((await call("/v1/auth/login", { body: { username: "lena", password: "wrong-" + i } })).status).toBe(401);
    }
    expect((await call("/v1/auth/login", { body: { username: "lena", password: "initial-pass-1" } })).status).toBe(429);
    expect((await call("/v1/auth/login", { body: ADMIN })).status).toBe(200);
  });

  it("rejects cross-origin writes made with a session cookie", async () => {
    const cookie = await login(ADMIN.username, ADMIN.password);
    const res = await call("/v1/mailboxes", { cookie, body: {}, headers: { Origin: "https://evil.test" } });
    expect(res.status).toBe(403);
  });
});

describe("user administration", () => {
  it("lets the admin create, list, reset, disable and delete users", async () => {
    const admin = await login(ADMIN.username, ADMIN.password);
    const carol = await createUser(admin, "Carol");
    expect(carol.username).toBe("carol");
    expect((await call("/v1/admin/users", { cookie: admin, body: { username: "carol", password: "another-pass" } })).status).toBe(409);
    expect((await call("/v1/admin/users", { cookie: admin, body: { username: "admin", password: "another-pass" } })).status).toBe(409);
    expect((await call("/v1/admin/users", { cookie: admin, body: { username: "dave", password: "short" } })).status).toBe(400);

    const users = (await json(await call("/v1/admin/users", { cookie: admin }))).users;
    expect(users.map((u: any) => u.username)).toEqual(expect.arrayContaining(["carol", "alice", "bob"]));
    expect(JSON.stringify(users)).not.toMatch(/password|pbkdf2/);

    const session = await login("carol", "initial-pass-1");
    const reset = await call(`/v1/admin/users/${carol.id}`, { cookie: admin, method: "PATCH", body: { password: "reset-pass-22" } });
    expect(reset.status).toBe(200);
    expect((await call("/v1/auth/me", { cookie: session })).status).toBe(401);
    expect((await call("/v1/auth/login", { body: { username: "carol", password: "initial-pass-1" } })).status).toBe(401);
    await login("carol", "reset-pass-22");

    await call(`/v1/admin/users/${carol.id}`, { cookie: admin, method: "PATCH", body: { disabled: true } });
    expect((await call("/v1/auth/login", { body: { username: "carol", password: "reset-pass-22" } })).status).toBe(401);

    expect((await call(`/v1/admin/users/${carol.id}`, { cookie: admin, method: "DELETE" })).status).toBe(200);
    expect((await call(`/v1/admin/users/${carol.id}`, { cookie: admin, method: "DELETE" })).status).toBe(404);
  });

  it("is admin only", async () => {
    const admin = await login(ADMIN.username, ADMIN.password);
    await createUser(admin, "erin");
    const erin = await login("erin", "initial-pass-1");
    expect((await call("/v1/admin/users", { cookie: erin })).status).toBe(403);
    expect((await call("/v1/admin/users", { token: KEY })).status).toBe(403);
    expect((await call("/v1/admin/users", { cookie: erin, body: { username: "x1", password: "password123" } })).status).toBe(403);
  });

  it("lets users change their own password", async () => {
    const admin = await login(ADMIN.username, ADMIN.password);
    await createUser(admin, "frank");
    const frank = await login("frank", "initial-pass-1");
    const bad = await call("/v1/auth/password", { cookie: frank, body: { current_password: "wrong", new_password: "brand-new-pass" } });
    expect(bad.status).toBe(400);
    const ok = await call("/v1/auth/password", { cookie: frank, body: { current_password: "initial-pass-1", new_password: "brand-new-pass" } });
    expect(ok.status).toBe(200);
    expect((await call("/v1/auth/me", { cookie: frank })).status).toBe(200);
    await login("frank", "brand-new-pass");
  });
});

describe("scoping", () => {
  it("shows users only their own mailboxes and mail, and the admin everything", async () => {
    const admin = await login(ADMIN.username, ADMIN.password);
    await createUser(admin, "gina");
    await createUser(admin, "hank");
    const gina = await login("gina", "initial-pass-1");
    const hank = await login("hank", "initial-pass-1");

    const ginaBox = (await json(await call("/v1/mailboxes", { cookie: gina, body: {} }))) as any;
    const hankBox = (await json(await call("/v1/mailboxes", { cookie: hank, body: {} }))) as any;
    expect(ginaBox.source).toBe("web");
    expect(ginaBox.owner).toBe("gina");
    const { id: msgId } = await deliver({ to: ginaBox.address, text: "code 123456" });

    const ginaList = (await json(await call("/v1/mailboxes", { cookie: gina }))).mailboxes.map((m: any) => m.id);
    expect(ginaList).toEqual([ginaBox.id]);
    expect((await call(`/v1/mailboxes/${hankBox.id}`, { cookie: gina })).status).toBe(404);
    expect((await call(`/v1/mailboxes/${ginaBox.id}/messages`, { cookie: hank })).status).toBe(404);
    expect((await call(`/v1/messages/${msgId}`, { cookie: hank })).status).toBe(404);
    expect((await call(`/v1/messages/${msgId}`, { cookie: hank, method: "DELETE" })).status).toBe(404);
    expect((await call(`/v1/mailboxes/${ginaBox.id}`, { cookie: hank, method: "DELETE" })).status).toBe(404);

    const all = (await json(await call("/v1/mailboxes", { cookie: admin }))).mailboxes;
    expect(all.map((m: any) => m.id)).toEqual(expect.arrayContaining([ginaBox.id, hankBox.id]));
    expect(all.find((m: any) => m.id === ginaBox.id).owner).toBe("gina");
    expect((await json(await call(`/v1/messages/${msgId}`, { cookie: admin }))).otp).toBe("123456");

    const adminBox = await json(await call("/v1/mailboxes", { cookie: admin, body: {} }));
    expect(adminBox.owner).toBe("admin");
    expect((await json(await call("/v1/mailboxes", { cookie: gina }))).mailboxes).toHaveLength(1);
  });

  it("scopes API keys to the user that created them", async () => {
    const box = await createBox(KEY);
    expect(box.owner).toBe("alice");
    const { id } = await deliver({ to: box.address, text: "hello" });
    expect((await call(`/v1/messages/${id}`, { token: OTHER_KEY })).status).toBe(404);
    expect((await call(`/v1/mailboxes/${box.id}/wait`, { token: OTHER_KEY, body: { timeout_seconds: 0 } })).status).toBe(404);
    const bobs = (await json(await call("/v1/mailboxes", { token: OTHER_KEY }))).mailboxes.map((m: any) => m.id);
    expect(bobs).not.toContain(box.id);
  });
});

describe("API keys", () => {
  it("are created, listed and revoked per user", async () => {
    const admin = await login(ADMIN.username, ADMIN.password);
    await createUser(admin, "ivy");
    await createUser(admin, "jack");
    const ivy = await login("ivy", "initial-pass-1");
    const jack = await login("jack", "initial-pass-1");

    const created = await json(await call("/v1/keys", { cookie: ivy, body: { name: "Claude" } }));
    expect(created.key).toMatch(/^fmk_/);
    const listed = (await json(await call("/v1/keys", { cookie: ivy }))).keys;
    expect(listed).toEqual([expect.objectContaining({ id: created.id, name: "Claude", prefix: created.key.slice(0, 10) })]);
    expect(JSON.stringify(listed)).not.toContain(created.key);
    expect((await json(await call("/v1/keys", { cookie: jack }))).keys).toEqual([]);

    const box = await json(await call("/v1/mailboxes", { token: created.key, body: {} }));
    expect(box).toMatchObject({ source: "api", owner: "ivy" });
    expect((await json(await call("/v1/mailboxes", { cookie: ivy }))).mailboxes.map((m: any) => m.id)).toContain(box.id);
    expect((await call(`/v1/mailboxes/${box.id}`, { cookie: jack })).status).toBe(404);

    const mcp = await call("/mcp", {
      token: created.key,
      body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_mailboxes", arguments: {} } },
    });
    const listedViaMcp = JSON.parse((await json(mcp)).result.content[0].text).mailboxes.map((m: any) => m.id);
    expect(listedViaMcp).toEqual([box.id]);

    expect((await call(`/v1/keys/${created.id}`, { cookie: jack, method: "DELETE" })).status).toBe(404);
    expect((await call(`/v1/keys/${created.id}`, { cookie: ivy, method: "DELETE" })).status).toBe(200);
    expect((await call("/v1/mailboxes", { token: created.key })).status).toBe(401);
  });

  it("stop working when their user is disabled or deleted", async () => {
    const admin = await login(ADMIN.username, ADMIN.password);
    const kim = await createUser(admin, "kim");
    const session = await login("kim", "initial-pass-1");
    const { key } = await json(await call("/v1/keys", { cookie: session, body: {} }));
    const box = await json(await call("/v1/mailboxes", { token: key, body: {} }));
    await call(`/v1/admin/users/${kim.id}`, { cookie: admin, method: "PATCH", body: { disabled: true } });
    expect((await call("/v1/mailboxes", { token: key })).status).toBe(401);
    expect((await call("/mcp", { token: key, body: { jsonrpc: "2.0", id: 1, method: "initialize" } })).status).toBe(401);
    await call(`/v1/admin/users/${kim.id}`, { cookie: admin, method: "DELETE" });
    expect((await call(`/v1/mailboxes/${box.id}`, { cookie: admin })).status).toBe(404);
  });

  it("does not let a session cookie open the MCP endpoint", async () => {
    const admin = await login(ADMIN.username, ADMIN.password);
    expect((await call("/mcp", { cookie: admin, body: { jsonrpc: "2.0", id: 1, method: "initialize" } })).status).toBe(401);
  });
});
