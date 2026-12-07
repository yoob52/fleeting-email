import { getConfig, type Env } from "./env";
import { resolvePrincipal } from "./auth";
import * as svc from "./service";
import { HttpError } from "./util";

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const SERVER_INFO = { name: "fleeting-email", title: "Fleeting Mail", version: "0.1.0" };
const INSTRUCTIONS =
  "Receive-only temporary email. Create a mailbox, give its address to the service you are signing up for, " +
  "then call wait_for_message to block until the email arrives. Messages include an extracted `otp` when a one-time code is found.";

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, any>;
}

const filterProps = {
  from: { type: "string", description: "Only messages whose sender address or name contains this text" },
  subject_contains: { type: "string", description: "Only messages whose subject contains this text" },
  since: { type: "string", description: "Only messages received after this ISO 8601 time" },
};

export const TOOLS = [
  {
    name: "create_mailbox",
    title: "Create mailbox",
    description:
      "Create a new receive-only email address. Pass local_part to choose the name, otherwise it is random; when the user has a fixed prefix it is put first (prefix.local_part or prefix.random). Set permanent for a long-term mailbox that never expires. Returns its mailbox_id, address and expiry (null when permanent).",
    inputSchema: {
      type: "object",
      properties: {
        local_part: { type: "string", description: "Name before @ (a-z, 0-9, . _ -), after the user's fixed prefix if set; fails if the address is taken" },
        domain: { type: "string", description: "Receiving domain; defaults to the first configured domain" },
        ttl_hours: { type: "number", description: "Hours until the mailbox and its mail are deleted" },
        permanent: { type: "boolean", description: "Keep the mailbox until it is deleted; ignores ttl_hours" },
      },
    },
  },
  {
    name: "list_mailboxes",
    title: "List mailboxes",
    description: "List the live mailboxes this API key's user can access, with message counts.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "list_messages",
    title: "List messages",
    description: "List messages in a mailbox, newest first (summaries with preview and extracted otp).",
    inputSchema: {
      type: "object",
      properties: { mailbox_id: { type: "string" }, ...filterProps, unread_only: { type: "boolean" }, limit: { type: "number" } },
      required: ["mailbox_id"],
    },
  },
  {
    name: "get_message",
    title: "Read message",
    description: "Read one message in full: sender, subject, plain text, HTML and extracted otp. Marks it read.",
    inputSchema: { type: "object", properties: { message_id: { type: "string" } }, required: ["message_id"] },
  },
  {
    name: "wait_for_message",
    title: "Wait for message",
    description:
      "Block until a matching message arrives (up to timeout_seconds, max 60) and return it in full. " +
      "Without `since`, returns the oldest unread matching message. Returns timed_out=true when nothing arrived.",
    inputSchema: {
      type: "object",
      properties: { mailbox_id: { type: "string" }, ...filterProps, timeout_seconds: { type: "number" } },
      required: ["mailbox_id"],
    },
  },
  {
    name: "delete_mailbox",
    title: "Delete mailbox",
    description: "Delete a mailbox and all of its messages now.",
    inputSchema: { type: "object", properties: { mailbox_id: { type: "string" } }, required: ["mailbox_id"] },
  },
];

function requireString(args: Record<string, any>, name: string): string {
  const value = args[name];
  if (typeof value !== "string" || !value) throw new HttpError(400, "invalid_argument", `${name} is required`);
  return value;
}

async function callTool(env: Env, principal: svc.Principal, name: string, args: Record<string, any>): Promise<unknown> {
  switch (name) {
    case "create_mailbox": {
      const mailbox = await svc.createMailbox(env, principal, args);
      return { mailbox_id: mailbox.id, ...mailbox };
    }
    case "list_mailboxes":
      return { mailboxes: await svc.listMailboxes(env, principal) };
    case "list_messages":
      return { messages: await svc.listMessages(env, principal, requireString(args, "mailbox_id"), args, Number(args.limit) || 20) };
    case "get_message":
      return svc.getMessage(env, principal, requireString(args, "message_id"));
    case "wait_for_message":
      return svc.waitForMessage(env, principal, requireString(args, "mailbox_id"), args);
    case "delete_mailbox":
      return svc.deleteMailbox(env, principal, requireString(args, "mailbox_id"));
    default:
      throw new HttpError(404, "unknown_tool", `Unknown tool: ${name}`);
  }
}

const rpcError = (id: JsonRpcRequest["id"], code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

async function handleRpc(env: Env, principal: svc.Principal, req: JsonRpcRequest) {
  const { id, method, params = {} } = req;
  switch (method) {
    case "initialize": {
      const requested = params.protocolVersion;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: `${INSTRUCTIONS} Domains: ${getConfig(env).domains.join(", ")}.`,
        },
      };
    }
    case "ping":
      return { jsonrpc: "2.0", id, result: {} };
    case "tools/list":
      return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
    case "tools/call": {
      try {
        const result = await callTool(env, principal, String(params.name), params.arguments || {});
        return {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], structuredContent: result, isError: false },
        };
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
        if (err.code === "unknown_tool") return rpcError(id, -32602, err.message);
        return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `${err.code}: ${err.message}` }], isError: true } };
      }
    }
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

/** Stateless MCP Streamable HTTP endpoint answering with plain JSON responses. */
export async function handleMcp(request: Request, env: Env): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id",
      },
    });
  }
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
  const json = (data: unknown, status = 200, extra: Record<string, string> = {}) =>
    Response.json(data, { status, headers: { "Access-Control-Allow-Origin": "*", ...extra } });

  const principal = await resolvePrincipal(env, request);
  if (principal?.via !== "key") {
    return json(rpcError(null, -32001, "Unauthorized: send Authorization: Bearer <API key>"), 401, { "WWW-Authenticate": "Bearer" });
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return json(rpcError(null, -32700, "Parse error"), 400);
  }
  const batch = Array.isArray(payload);
  const requests = (batch ? payload : [payload]) as JsonRpcRequest[];
  const responses = [];
  for (const req of requests) {
    if (!req || typeof req.method !== "string") {
      responses.push(rpcError(null, -32600, "Invalid Request"));
      continue;
    }
    if (req.id === undefined || req.id === null) continue; // notification
    responses.push(await handleRpc(env, principal, req));
  }
  if (!responses.length) return new Response(null, { status: 202, headers: { "Access-Control-Allow-Origin": "*" } });
  return json(batch ? responses : responses[0]);
}
