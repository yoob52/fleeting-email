import PostalMime from "postal-mime";
import { getConfig, type Env } from "./env";
import { extractOtp } from "./otp";
import { htmlToText, randomString, truncate } from "./util";

const MAX_TEXT = 200_000;
const MAX_HTML = 400_000;
const MAX_RAW = 600_000;

export interface IncomingEmail {
  from: string;
  to: string;
  raw: ReadableStream | ArrayBuffer | string;
  rawSize: number;
  setReject(reason: string): void;
}

/** Stores an inbound email for a live mailbox, rejecting anything else. Returns the new message id. */
export async function receiveEmail(message: IncomingEmail, env: Env): Promise<string | null> {
  const config = getConfig(env);
  const to = message.to.trim().toLowerCase();
  const domain = to.split("@")[1] || "";
  if (!config.domains.includes(domain)) {
    message.setReject("Unknown domain");
    return null;
  }
  if (message.rawSize > config.maxMessageBytes) {
    message.setReject("Message too large");
    return null;
  }
  const mailbox = await env.DB.prepare("SELECT id FROM mailboxes WHERE address = ? AND expires_at > ?")
    .bind(to, Date.now())
    .first<{ id: string }>();
  if (!mailbox) {
    message.setReject("Mailbox does not exist");
    return null;
  }

  const raw = await new Response(message.raw).arrayBuffer();
  const parsed = await PostalMime.parse(raw);
  const html = parsed.html ? truncate(parsed.html, MAX_HTML) : null;
  const text = truncate(parsed.text?.trim() || (html ? htmlToText(html) : ""), MAX_TEXT);
  const subject = truncate(parsed.subject || "", 998);
  const fromAddress = parsed.from?.address || message.from;
  const id = "msg_" + randomString(20);

  await env.DB.prepare(
    `INSERT INTO messages (id, mailbox_id, from_address, from_name, to_address, subject, text, html, raw, otp, size, received_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      mailbox.id,
      fromAddress.toLowerCase(),
      parsed.from?.name || "",
      to,
      subject,
      text,
      html,
      truncate(new TextDecoder().decode(raw), MAX_RAW),
      extractOtp(subject, text),
      raw.byteLength,
      Date.now(),
    )
    .run();
  return id;
}
