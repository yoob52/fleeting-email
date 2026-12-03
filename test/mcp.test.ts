import { describe, expect, it } from "vitest";
import { KEY, OTHER_KEY, call, deliver } from "./helpers";

let nextId = 1;
async function rpc(method: string, params: unknown = {}, token = KEY) {
  const res = await call("/mcp", { token, body: { jsonrpc: "2.0", id: nextId++, method, params } });
  return { status: res.status, body: (await res.json()) as any };
}
async function tool(name: string, args: Record<string, unknown> = {}, token = KEY) {
  const { body } = await rpc("tools/call", { name, arguments: args }, token);
  return body.result;
}

describe("MCP endpoint", () => {
  it("requires an API key", async () => {
    const res = await call("/mcp", { body: { jsonrpc: "2.0", id: 1, method: "initialize" } });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe("Bearer");
  });

  it("initializes and lists tools", async () => {
    const init = await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect(init.body.result).toMatchObject({ protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fleeting-email" } });
    const tools = await rpc("tools/list");
    expect(tools.body.result.tools.map((t: any) => t.name)).toEqual([
      "create_mailbox",
      "list_mailboxes",
      "list_messages",
      "get_message",
      "wait_for_message",
      "delete_mailbox",
    ]);
  });

  it("accepts notifications with 202 and rejects unknown methods", async () => {
    const res = await call("/mcp", { token: KEY, body: { jsonrpc: "2.0", method: "notifications/initialized" } });
    expect(res.status).toBe(202);
    expect((await rpc("does/not/exist")).body.error.code).toBe(-32601);
  });

  it("runs the create → wait → read flow", async () => {
    const created = await tool("create_mailbox", { ttl_hours: 2 });
    expect(created.isError).toBe(false);
    const box = created.structuredContent;
    expect(box.address).toMatch(/@mail\.test$/);
    expect(box.token).toBeUndefined();

    const empty = await tool("wait_for_message", { mailbox_id: box.mailbox_id, timeout_seconds: 0 });
    expect(empty.structuredContent).toEqual({ message: null, timed_out: true });

    const { id } = await deliver({ to: box.address, subject: "Verify", text: "Your verification code is 739204" });
    const waited = await tool("wait_for_message", { mailbox_id: box.mailbox_id, timeout_seconds: 5 });
    expect(waited.structuredContent.message).toMatchObject({ id, otp: "739204" });

    const listed = await tool("list_messages", { mailbox_id: box.mailbox_id });
    expect(listed.structuredContent.messages).toHaveLength(1);
    const read = await tool("get_message", { message_id: id });
    expect(read.structuredContent.text).toContain("739204");
    expect(JSON.parse(read.content[0].text).id).toBe(id);

    const boxes = await tool("list_mailboxes");
    expect(boxes.structuredContent.mailboxes.some((b: any) => b.id === box.mailbox_id)).toBe(true);

    const foreign = await tool("get_message", { message_id: id }, OTHER_KEY);
    expect(foreign.isError).toBe(true);

    expect((await tool("delete_mailbox", { mailbox_id: box.mailbox_id })).structuredContent).toEqual({ deleted: true });
  });

  it("reports bad arguments as tool errors", async () => {
    const res = await tool("list_messages", {});
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("mailbox_id is required");
  });
});
