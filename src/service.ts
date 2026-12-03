import { getConfig, type Env } from "./env";
import { HttpError, randomString, randomToken, sha256Hex, sleep, timingSafeEqual } from "./util";

export type Principal = { kind: "key"; owner: string } | { kind: "token"; tokenHash: string };

interface MailboxRow {
  id: string;
  address: string;
  token_hash: string;
  owner: string | null;
  source: string;
  created_at: number;
  expires_at: number;
  message_count?: number;
  unread_count?: number;
}

interface MessageRow {
  id: string;
  mailbox_id: string;
  from_address: string;
  from_name: string;
  to_address: string;
  subject: string;
  text: string;
  html: string | null;
  raw?: string | null;
  otp: string | null;
  size: number;
  received_at: number;
  read_at: number | null;
}

const WORDS = ["maple", "orbit", "moss", "cloud", "pebble", "luna", "fern", "breeze", "river", "cedar", "ember", "tide"];
const SUMMARY_COLUMNS =
  "id, mailbox_id, from_address, from_name, to_address, subject, substr(text, 1, 400) AS text, NULL AS html, otp, size, received_at, read_at";
const DETAIL_COLUMNS =
  "id, mailbox_id, from_address, from_name, to_address, subject, text, html, otp, size, received_at, read_at";

const iso = (ms: number) => new Date(ms).toISOString();

export function mailboxView(row: MailboxRow) {
  return {
    id: row.id,
    address: row.address,
    source: row.source,
    created_at: iso(row.created_at),
    expires_at: iso(row.expires_at),
    ...(row.message_count !== undefined ? { message_count: row.message_count } : {}),
    ...(row.unread_count !== undefined ? { unread_count: row.unread_count } : {}),
  };
}

function preview(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 160);
}

export function messageSummary(row: MessageRow) {
  return {
    id: row.id,
    mailbox_id: row.mailbox_id,
    from: { address: row.from_address, name: row.from_name },
    to: row.to_address,
    subject: row.subject,
    preview: preview(row.text),
    otp: row.otp,
    size: row.size,
    received_at: iso(row.received_at),
    read: row.read_at !== null,
  };
}

export function messageDetail(row: MessageRow) {
  return { ...messageSummary(row), text: row.text, html: row.html };
}

/** Resolves the bearer token of a request to an API key owner or a mailbox token. */
export async function resolvePrincipal(env: Env, authorization: string | null | undefined): Promise<Principal | null> {
  const match = authorization?.match(/^Bearer\s+(\S+)$/i);
  if (!match) return null;
  const token = match[1];
  const keys = (env.API_KEYS || "")
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean);
  if (keys.some((k) => timingSafeEqual(k, token))) {
    return { kind: "key", owner: "key:" + (await sha256Hex(token)).slice(0, 16) };
  }
  return { kind: "token", tokenHash: await sha256Hex(token) };
}

function canAccess(row: MailboxRow, principal: Principal | null): boolean {
  if (!principal) return false;
  if (principal.kind === "key") return row.owner === principal.owner;
  return timingSafeEqual(row.token_hash, principal.tokenHash);
}

async function loadMailbox(env: Env, principal: Principal | null, id: string): Promise<MailboxRow> {
  if (!principal) throw new HttpError(401, "unauthorized", "Missing or invalid Authorization header");
  const row = await env.DB.prepare("SELECT * FROM mailboxes WHERE id = ? AND expires_at > ?")
    .bind(id, Date.now())
    .first<MailboxRow>();
  if (!row || !canAccess(row, principal)) throw new HttpError(404, "mailbox_not_found", "Mailbox not found or expired");
  return row;
}

export interface CreateMailboxInput {
  domain?: string;
  ttl_hours?: number;
}

export async function createMailbox(env: Env, principal: Principal | null, input: CreateMailboxInput, source: string) {
  const config = getConfig(env);
  if (!config.domains.length) throw new HttpError(500, "no_domain", "No receiving domain is configured");
  const domain = (input.domain || config.domains[0]).toLowerCase();
  if (!config.domains.includes(domain)) throw new HttpError(400, "invalid_domain", `Domain must be one of: ${config.domains.join(", ")}`);
  const ttl = input.ttl_hours === undefined ? config.defaultTtlHours : Number(input.ttl_hours);
  if (!Number.isFinite(ttl) || ttl <= 0 || ttl > config.maxTtlHours) {
    throw new HttpError(400, "invalid_ttl", `ttl_hours must be between 0 and ${config.maxTtlHours}`);
  }
  const owner = principal?.kind === "key" ? principal.owner : null;
  const token = randomToken("fm_");
  const tokenHash = await sha256Hex(token);
  const now = Date.now();
  const expires = now + Math.round(ttl * 3600_000);
  for (let attempt = 0; attempt < 5; attempt++) {
    const word = WORDS[crypto.getRandomValues(new Uint8Array(1))[0] % WORDS.length];
    const row: MailboxRow = {
      id: "mb_" + randomString(16),
      address: `${word}.${randomString(4)}@${domain}`,
      token_hash: tokenHash,
      owner,
      source,
      created_at: now,
      expires_at: expires,
    };
    const result = await env.DB.prepare(
      "INSERT OR IGNORE INTO mailboxes (id, address, token_hash, owner, source, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
      .bind(row.id, row.address, row.token_hash, row.owner, row.source, row.created_at, row.expires_at)
      .run();
    if (result.meta.changes) return { ...mailboxView(row), token };
  }
  throw new HttpError(503, "address_collision", "Could not allocate a unique address, try again");
}

const COUNTS = `(SELECT COUNT(*) FROM messages m WHERE m.mailbox_id = mailboxes.id) AS message_count,
  (SELECT COUNT(*) FROM messages m WHERE m.mailbox_id = mailboxes.id AND m.read_at IS NULL) AS unread_count`;

export async function listMailboxes(env: Env, principal: Principal | null) {
  if (principal?.kind !== "key") throw new HttpError(401, "unauthorized", "Listing mailboxes requires an API key");
  const { results } = await env.DB.prepare(
    `SELECT *, ${COUNTS} FROM mailboxes WHERE owner = ? AND expires_at > ? ORDER BY created_at DESC LIMIT 200`,
  )
    .bind(principal.owner, Date.now())
    .all<MailboxRow>();
  return results.map(mailboxView);
}

export async function getMailbox(env: Env, principal: Principal | null, id: string) {
  await loadMailbox(env, principal, id);
  const row = await env.DB.prepare(`SELECT *, ${COUNTS} FROM mailboxes WHERE id = ?`).bind(id).first<MailboxRow>();
  return mailboxView(row!);
}

export async function deleteMailbox(env: Env, principal: Principal | null, id: string) {
  await loadMailbox(env, principal, id);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM messages WHERE mailbox_id = ?").bind(id),
    env.DB.prepare("DELETE FROM mailboxes WHERE id = ?").bind(id),
  ]);
  return { deleted: true };
}

export interface MessageFilter {
  from?: string;
  subject_contains?: string;
  since?: string | number;
  unread_only?: boolean;
}

function parseSince(since: string | number | undefined): number | null {
  if (since === undefined || since === null || since === "") return null;
  const ms = typeof since === "number" ? since : /^\d+$/.test(since) ? Number(since) : Date.parse(since);
  if (!Number.isFinite(ms)) throw new HttpError(400, "invalid_since", "since must be an ISO 8601 time or epoch milliseconds");
  return ms;
}

function filterSql(filter: MessageFilter) {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filter.from) {
    clauses.push("(instr(lower(from_address), ?) > 0 OR instr(lower(from_name), ?) > 0)");
    params.push(filter.from.toLowerCase(), filter.from.toLowerCase());
  }
  if (filter.subject_contains) {
    clauses.push("instr(lower(subject), ?) > 0");
    params.push(filter.subject_contains.toLowerCase());
  }
  const since = parseSince(filter.since);
  if (since !== null) {
    clauses.push("received_at > ?");
    params.push(since);
  }
  if (filter.unread_only) clauses.push("read_at IS NULL");
  return { sql: clauses.map((c) => " AND " + c).join(""), params };
}

export async function listMessages(env: Env, principal: Principal | null, mailboxId: string, filter: MessageFilter = {}, limit = 50) {
  await loadMailbox(env, principal, mailboxId);
  const { sql, params } = filterSql(filter);
  const { results } = await env.DB.prepare(
    `SELECT ${SUMMARY_COLUMNS} FROM messages WHERE mailbox_id = ?${sql} ORDER BY received_at DESC LIMIT ?`,
  )
    .bind(mailboxId, ...params, Math.min(Math.max(limit, 1), 100))
    .all<MessageRow>();
  return results.map(messageSummary);
}

async function loadMessage(env: Env, principal: Principal | null, id: string, columns: string): Promise<MessageRow> {
  const row = await env.DB.prepare(`SELECT ${columns} FROM messages WHERE id = ?`).bind(id).first<MessageRow>();
  if (!row) throw new HttpError(404, "message_not_found", "Message not found");
  try {
    await loadMailbox(env, principal, row.mailbox_id);
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) throw new HttpError(404, "message_not_found", "Message not found");
    throw err;
  }
  return row;
}

async function markRead(env: Env, row: MessageRow) {
  if (row.read_at !== null) return;
  row.read_at = Date.now();
  await env.DB.prepare("UPDATE messages SET read_at = ? WHERE id = ? AND read_at IS NULL").bind(row.read_at, row.id).run();
}

export async function getMessage(env: Env, principal: Principal | null, id: string) {
  const row = await loadMessage(env, principal, id, DETAIL_COLUMNS);
  await markRead(env, row);
  return messageDetail(row);
}

export async function getRawMessage(env: Env, principal: Principal | null, id: string): Promise<string> {
  const row = await loadMessage(env, principal, id, "id, mailbox_id, raw");
  return row.raw || "";
}

export async function deleteMessage(env: Env, principal: Principal | null, id: string) {
  await loadMessage(env, principal, id, "id, mailbox_id");
  await env.DB.prepare("DELETE FROM messages WHERE id = ?").bind(id).run();
  return { deleted: true };
}

export interface WaitInput extends MessageFilter {
  timeout_seconds?: number;
}

export const MAX_WAIT_SECONDS = 60;

/**
 * Waits for the oldest matching message: received after `since`, or any unread one when
 * `since` is omitted. Returns it as read, or null on timeout.
 */
export async function waitForMessage(env: Env, principal: Principal | null, mailboxId: string, input: WaitInput, pollMs = 2000) {
  await loadMailbox(env, principal, mailboxId);
  const timeout = Math.min(Math.max(Number(input.timeout_seconds ?? 30) || 0, 0), MAX_WAIT_SECONDS);
  const filter: MessageFilter = { ...input, unread_only: input.since === undefined || input.since === "" ? true : input.unread_only };
  const { sql, params } = filterSql(filter);
  const deadline = Date.now() + timeout * 1000;
  for (;;) {
    const row = await env.DB.prepare(
      `SELECT ${DETAIL_COLUMNS} FROM messages WHERE mailbox_id = ?${sql} ORDER BY received_at ASC LIMIT 1`,
    )
      .bind(mailboxId, ...params)
      .first<MessageRow>();
    if (row) {
      await markRead(env, row);
      return { message: messageDetail(row), timed_out: false };
    }
    const left = deadline - Date.now();
    if (left <= 0) return { message: null, timed_out: true };
    await sleep(Math.min(pollMs, left));
  }
}

export async function cleanupExpired(env: Env, now = Date.now()) {
  const [messages, mailboxes] = await env.DB.batch([
    env.DB.prepare("DELETE FROM messages WHERE mailbox_id IN (SELECT id FROM mailboxes WHERE expires_at <= ?)").bind(now),
    env.DB.prepare("DELETE FROM mailboxes WHERE expires_at <= ?").bind(now),
  ]);
  return { messages: messages.meta.changes, mailboxes: mailboxes.meta.changes };
}
