import { getConfig, type Env } from "./env";
import { ADMIN_ID, requireAuth, type Principal } from "./auth";
import { HttpError, randomString, sleep } from "./util";

export type { Principal };

interface MailboxRow {
  id: string;
  address: string;
  owner: string;
  owner_name?: string | null;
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
const JOINED_SUMMARY_COLUMNS =
  "messages.id, messages.mailbox_id, from_address, from_name, to_address, subject, substr(messages.text, 1, 400) AS text, NULL AS html, otp, size, received_at, read_at";
const DETAIL_COLUMNS =
  "id, mailbox_id, from_address, from_name, to_address, subject, text, html, otp, size, received_at, read_at";

const iso = (ms: number) => new Date(ms).toISOString();

/** expires_at of a long-term mailbox: far enough away that every "still live" check keeps passing. */
export const PERMANENT_EXPIRES_AT = Date.UTC(9999, 11, 31);

export function mailboxView(row: MailboxRow) {
  return {
    id: row.id,
    address: row.address,
    owner: row.owner_name ?? null,
    source: row.source,
    created_at: iso(row.created_at),
    expires_at: row.expires_at >= PERMANENT_EXPIRES_AT ? null : iso(row.expires_at),
    permanent: row.expires_at >= PERMANENT_EXPIRES_AT,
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

function canAccess(row: MailboxRow, principal: Principal): boolean {
  return principal.role === "admin" || row.owner === principal.userId;
}

async function loadMailbox(env: Env, principal: Principal | null, id: string): Promise<MailboxRow> {
  const p = requireAuth(principal);
  const row = await env.DB.prepare("SELECT * FROM mailboxes WHERE id = ? AND expires_at > ?")
    .bind(id, Date.now())
    .first<MailboxRow>();
  if (!row || !canAccess(row, p)) throw new HttpError(404, "mailbox_not_found", "Mailbox not found or expired");
  return row;
}

export interface CreateMailboxInput {
  domain?: string;
  ttl_hours?: number;
  local_part?: string;
  permanent?: boolean;
}

const LOCAL_PART = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/;
const MAX_LOCAL_PART = 32;
const MAX_PREFIX = 20;

function normalizeLocalPart(value: unknown, field: string, max: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new HttpError(400, `invalid_${field}`, `${field} must be a string`);
  const v = value.trim().toLowerCase();
  if (!v) return null;
  if (v.length > max || !LOCAL_PART.test(v) || v.includes("..")) {
    throw new HttpError(
      400,
      `invalid_${field}`,
      `${field} must be 1-${max} characters of a-z, 0-9, ".", "_" or "-", starting and ending with a letter or digit`,
    );
  }
  return v;
}

export async function getSettings(env: Env, principal: Principal | null) {
  const p = requireAuth(principal);
  const row = await env.DB.prepare("SELECT mailbox_prefix FROM user_settings WHERE user_id = ?")
    .bind(p.userId)
    .first<{ mailbox_prefix: string | null }>();
  return { mailbox_prefix: row?.mailbox_prefix ?? null };
}

export async function updateSettings(env: Env, principal: Principal | null, input: { mailbox_prefix?: string | null }) {
  const p = requireAuth(principal);
  const prefix = normalizeLocalPart(input.mailbox_prefix, "mailbox_prefix", MAX_PREFIX);
  await env.DB.prepare(
    "INSERT INTO user_settings (user_id, mailbox_prefix) VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET mailbox_prefix = excluded.mailbox_prefix",
  )
    .bind(p.userId, prefix)
    .run();
  return { mailbox_prefix: prefix };
}

export async function createMailbox(env: Env, principal: Principal | null, input: CreateMailboxInput) {
  const p = requireAuth(principal);
  const config = getConfig(env);
  if (!config.domains.length) throw new HttpError(500, "no_domain", "No receiving domain is configured");
  const domain = (input.domain || config.domains[0]).toLowerCase();
  if (!config.domains.includes(domain)) throw new HttpError(400, "invalid_domain", `Domain must be one of: ${config.domains.join(", ")}`);
  if (input.permanent !== undefined && typeof input.permanent !== "boolean") {
    throw new HttpError(400, "invalid_permanent", "permanent must be a boolean");
  }
  const ttl = input.ttl_hours === undefined || input.permanent ? config.defaultTtlHours : Number(input.ttl_hours);
  if (!Number.isFinite(ttl) || ttl <= 0 || ttl > config.maxTtlHours) {
    throw new HttpError(400, "invalid_ttl", `ttl_hours must be between 0 and ${config.maxTtlHours}`);
  }
  const owner = p.userId;
  const source = p.via === "key" ? "api" : "web";
  const now = Date.now();
  const expires = input.permanent ? PERMANENT_EXPIRES_AT : now + Math.round(ttl * 3600_000);
  const insert = async (address: string) => {
    const row: MailboxRow = {
      id: "mb_" + randomString(16),
      address,
      owner,
      owner_name: p.username,
      source,
      created_at: now,
      expires_at: expires,
    };
    const result = await env.DB.prepare(
      "INSERT OR IGNORE INTO mailboxes (id, address, token_hash, owner, source, created_at, expires_at) VALUES (?, ?, '', ?, ?, ?, ?)",
    )
      .bind(row.id, row.address, row.owner, row.source, row.created_at, row.expires_at)
      .run();
    return result.meta.changes ? mailboxView(row) : null;
  };

  const { mailbox_prefix } = await getSettings(env, p);
  const localPart = normalizeLocalPart(input.local_part, "local_part", MAX_LOCAL_PART);
  if (localPart) {
    const address = `${mailbox_prefix ? mailbox_prefix + "." : ""}${localPart}@${domain}`;
    // An expired mailbox keeps its address until the cleanup cron runs; free it now.
    await env.DB.batch([
      env.DB.prepare("DELETE FROM messages WHERE mailbox_id IN (SELECT id FROM mailboxes WHERE address = ? AND expires_at <= ?)").bind(address, now),
      env.DB.prepare("DELETE FROM mailboxes WHERE address = ? AND expires_at <= ?").bind(address, now),
    ]);
    const box = await insert(address);
    if (!box) throw new HttpError(409, "address_taken", `${address} is already in use, choose another local_part`);
    return box;
  }

  for (let attempt = 0; attempt < 5; attempt++) {
    const word = WORDS[crypto.getRandomValues(new Uint8Array(1))[0] % WORDS.length];
    const box = await insert(`${mailbox_prefix ? mailbox_prefix + "." : ""}${word}.${randomString(4)}@${domain}`);
    if (box) return box;
  }
  throw new HttpError(503, "address_collision", "Could not allocate a unique address, try again");
}

const COUNTS = `(SELECT COUNT(*) FROM messages m WHERE m.mailbox_id = mailboxes.id) AS message_count,
  (SELECT COUNT(*) FROM messages m WHERE m.mailbox_id = mailboxes.id AND m.read_at IS NULL) AS unread_count`;

const OWNER_NAME = "COALESCE(users.username, CASE WHEN mailboxes.owner = ? THEN ? END) AS owner_name";
const WITH_OWNER = "FROM mailboxes LEFT JOIN users ON users.id = mailboxes.owner";

/** Live mailboxes the principal can see: all of them for the admin, otherwise the user's own. */
export async function listMailboxes(env: Env, principal: Principal | null) {
  const p = requireAuth(principal);
  const scope = p.role === "admin" ? "" : "AND mailboxes.owner = ?";
  const { results } = await env.DB.prepare(
    `SELECT mailboxes.*, ${OWNER_NAME}, ${COUNTS} ${WITH_OWNER} WHERE mailboxes.expires_at > ? ${scope} ORDER BY mailboxes.created_at DESC LIMIT 500`,
  )
    .bind(ADMIN_ID, env.ADMIN_USERNAME?.trim().toLowerCase() ?? null, Date.now(), ...(p.role === "admin" ? [] : [p.userId]))
    .all<MailboxRow>();
  return results.map(mailboxView);
}

export async function getMailbox(env: Env, principal: Principal | null, id: string) {
  await loadMailbox(env, principal, id);
  const row = await env.DB.prepare(`SELECT mailboxes.*, ${OWNER_NAME}, ${COUNTS} ${WITH_OWNER} WHERE mailboxes.id = ?`)
    .bind(ADMIN_ID, env.ADMIN_USERNAME?.trim().toLowerCase() ?? null, id)
    .first<MailboxRow>();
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

/** Mail across every live mailbox the principal can see, newest first; optionally one mailbox only. */
export async function listAllMessages(
  env: Env,
  principal: Principal | null,
  filter: MessageFilter & { mailbox_id?: string } = {},
  limit = 50,
) {
  const p = requireAuth(principal);
  if (filter.mailbox_id) return listMessages(env, p, filter.mailbox_id, filter, limit);
  const { sql, params } = filterSql(filter);
  const scope = p.role === "admin" ? "" : " AND mailboxes.owner = ?";
  const { results } = await env.DB.prepare(
    `SELECT ${JOINED_SUMMARY_COLUMNS} FROM messages JOIN mailboxes ON mailboxes.id = messages.mailbox_id WHERE mailboxes.expires_at > ?${scope}${sql} ORDER BY messages.received_at DESC LIMIT ?`,
  )
    .bind(Date.now(), ...(p.role === "admin" ? [] : [p.userId]), ...params, Math.min(Math.max(limit, 1), 100))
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
  // Only the owner's reads count, so an admin looking at someone's mail doesn't hide it from their waits.
  const box = await env.DB.prepare("SELECT owner FROM mailboxes WHERE id = ?").bind(row.mailbox_id).first<{ owner: string }>();
  if (box?.owner === principal!.userId) await markRead(env, row);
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
  const box = await loadMailbox(env, principal, mailboxId);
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
      if (box.owner === principal!.userId) await markRead(env, row);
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
    env.DB.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(now),
    env.DB.prepare("DELETE FROM login_failures WHERE window_start <= ?").bind(now - 86400_000),
  ]);
  return { messages: messages.meta.changes, mailboxes: mailboxes.meta.changes };
}
