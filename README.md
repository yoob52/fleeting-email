# 轻邮 · Fleeting Mail

Receive-only temporary email on Cloudflare. Create a random address, receive mail on it, and let it disappear on its own after a set time. Humans use the web UI; AI agents use the REST API or the built-in MCP server.

- **Inbound mail**: Cloudflare Email Routing → Worker `email()` handler → D1
- **Expiry**: every mailbox has a TTL; a cron trigger every 30 minutes deletes expired mailboxes and their messages
- **OTP detection**: numeric one-time codes are extracted into an `otp` field
- **Web UI**: `public/` (no build step); mailboxes created in the browser are kept in `localStorage`
- **REST API** under `/v1` and **MCP** (Streamable HTTP) at `/mcp`, both authenticated with an API key

![Inbox](docs/screenshots/01-inbox.png)

| AI access | Mobile |
| --- | --- |
| ![AI access](docs/screenshots/03-ai.png) | ![Mobile inbox](docs/screenshots/05-mobile-inbox.png) |

## Local development

Requires Node.js 20+.

```bash
npm ci
cp .dev.vars.example .dev.vars        # set API_KEYS (and optionally DOMAINS=mail.localhost)
npm run db:migrate:local
npm run dev                           # http://localhost:8787
```

Simulate an inbound email against the local Worker (the message needs `From`, `To` and `Message-ID` headers):

```bash
curl -X POST "http://localhost:8787/cdn-cgi/handler/email?from=noreply@example.org&to=<address>" \
  --data-binary $'From: noreply@example.org\r\nTo: <address>\r\nMessage-ID: <1@example.org>\r\nSubject: Your code\r\n\r\nYour code is 482916\r\n'
```

Checks:

```bash
npm run typecheck
npm test
npm run check        # typecheck + tests + wrangler dry-run build
```

## Deploying to Cloudflare

You need a Cloudflare account and a domain whose DNS is on Cloudflare (a subdomain such as `mail.example.com` works and keeps Email Routing off your main domain).

1. `npx wrangler login`
2. Create the database and copy the printed `database_id` into `wrangler.jsonc` (`d1_databases[0].database_id`):
   ```bash
   npx wrangler d1 create fleeting-email
   npm run db:migrate:remote
   ```
3. In `wrangler.jsonc`, set `vars.DOMAINS` to your receiving domain(s), comma-separated.
4. Set secrets:
   ```bash
   npx wrangler secret put API_KEYS        # one or more keys, comma-separated, e.g. a long random string
   npx wrangler secret put SITE_PASSWORD   # optional: require a password to create mailboxes in the web UI
   ```
5. `npm run deploy`
6. In the Cloudflare dashboard → your domain → **Email** → **Email Routing**: enable it (this adds the MX/SPF records), then under **Routing rules** set the **Catch-all address** action to **Send to a Worker** → `fleeting-email`.
7. Optional: add a custom domain for the Worker (Workers → fleeting-email → Settings → Domains & Routes), e.g. `inbox.example.com`.

### Configuration

| Name | Kind | Default | Meaning |
| --- | --- | --- | --- |
| `DOMAINS` | var | — | Receiving domains; the first is the default |
| `DEFAULT_TTL_HOURS` | var | `24` | TTL when none is given |
| `MAX_TTL_HOURS` | var | `72` | Upper bound for `ttl_hours` |
| `MAX_MESSAGE_BYTES` | var | `1048576` | Larger messages are rejected |
| `API_KEYS` | secret | — | Comma-separated API keys for `/v1` and `/mcp` |
| `SITE_PASSWORD` | secret | — | If set, keyless (web UI) mailbox creation needs `X-Site-Password` |

## Authentication

Every request uses `Authorization: Bearer <token>`, where the token is either:

- an **API key** from `API_KEYS`: can create mailboxes, list the mailboxes it created, and read their mail; or
- a **mailbox token** (`fm_…`), returned once when a mailbox is created without an API key (the web UI does this): gives access to that one mailbox only.

## REST API

All responses are JSON; errors look like `{"error": {"code": "...", "message": "..."}}`.

| Method | Path | Description |
| --- | --- | --- |
| GET | `/v1/config` | Public: domains, TTL limits, whether a site password is required |
| POST | `/v1/mailboxes` | Create a mailbox. Body: `{"domain"?, "ttl_hours"?}` → `{id, address, token, expires_at, …}` |
| GET | `/v1/mailboxes` | List the API key's live mailboxes with `message_count` / `unread_count` |
| GET | `/v1/mailboxes/:id` | One mailbox with counts |
| DELETE | `/v1/mailboxes/:id` | Delete a mailbox and its messages |
| GET | `/v1/mailboxes/:id/messages` | Message summaries, newest first. Query: `from`, `subject_contains`, `since`, `unread_only`, `limit` |
| POST | `/v1/mailboxes/:id/wait` | Long-poll for a message. Body: `{"timeout_seconds"? (≤60), "from"?, "subject_contains"?, "since"?}` → `{message, timed_out}` |
| GET | `/v1/messages/:id` | Full message: `text`, `html`, `otp`, sender, … (marks it read) |
| GET | `/v1/messages/:id/raw` | Original RFC 822 source |
| DELETE | `/v1/messages/:id` | Delete a message |

`wait` returns the oldest unread matching message when `since` is omitted, so calling it repeatedly walks through new mail one message at a time.

```bash
BASE=https://inbox.example.com KEY=your_api_key
BOX=$(curl -s -X POST $BASE/v1/mailboxes -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -d '{"ttl_hours":1}')
ID=$(echo "$BOX" | jq -r .id); echo "$BOX" | jq -r .address
curl -s -X POST $BASE/v1/mailboxes/$ID/wait -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -d '{"timeout_seconds":60}' | jq '.message.otp'
```

## MCP server

`POST /mcp` implements the MCP Streamable HTTP transport (stateless, JSON responses). Tools:

| Tool | Arguments | Result |
| --- | --- | --- |
| `create_mailbox` | `domain?`, `ttl_hours?` | `mailbox_id`, `address`, `expires_at` |
| `list_mailboxes` | — | live mailboxes for the key |
| `list_messages` | `mailbox_id`, `from?`, `subject_contains?`, `since?`, `unread_only?`, `limit?` | message summaries |
| `get_message` | `message_id` | full message with `text`, `html`, `otp` |
| `wait_for_message` | `mailbox_id`, `timeout_seconds?`, `from?`, `subject_contains?`, `since?` | `{message, timed_out}` |
| `delete_mailbox` | `mailbox_id` | `{deleted: true}` |

Client configuration (Claude Desktop, Cursor, Windsurf and other clients that support remote MCP servers):

```json
{
  "mcpServers": {
    "fleeting-mail": {
      "url": "https://inbox.example.com/mcp",
      "headers": { "Authorization": "Bearer your_api_key" }
    }
  }
}
```

Clients that only speak stdio can use a bridge such as `npx mcp-remote https://inbox.example.com/mcp --header "Authorization: Bearer your_api_key"`.

## Project layout

```
src/index.ts      Worker entry: fetch (API, MCP, assets), email, scheduled
src/api.ts        REST routes (Hono)
src/mcp.ts        MCP JSON-RPC endpoint and tool definitions
src/service.ts    Mailbox / message logic shared by API and MCP
src/email.ts      Inbound email parsing and storage
src/otp.ts        One-time code extraction
public/           Web UI
migrations/       D1 schema
test/             Vitest tests running in the Workers runtime
```

## License

MIT
