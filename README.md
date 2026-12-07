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
cp .dev.vars.example .dev.vars        # set ADMIN_USERNAME / ADMIN_PASSWORD (and optionally DOMAINS)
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
2. Keep your real settings out of git: copy the template into the gitignored `wrangler.production.jsonc` and edit only that copy.
   ```bash
   cp wrangler.jsonc wrangler.production.jsonc
   ```
3. Create the database and put the printed `database_id` into `wrangler.production.jsonc` (`d1_databases[0].database_id`); set `vars.DOMAINS` there to your receiving domain(s), comma-separated. Then apply the migrations:
   ```bash
   npx wrangler d1 create fleeting-email
   npm run db:migrate:remote
   ```
4. Set secrets:
   ```bash
   npx wrangler secret put ADMIN_USERNAME -c wrangler.production.jsonc  # administrator login name
   npx wrangler secret put ADMIN_PASSWORD -c wrangler.production.jsonc  # administrator password, a long random string
   ```
5. `npm run deploy`
6. In the Cloudflare dashboard → your domain → **Email** → **Email Routing**: enable it (this adds the MX/SPF records), then under **Routing rules** set the **Catch-all address** action to **Send to a Worker** → `fleeting-email`.
7. Optional: add a custom domain for the Worker (Workers → fleeting-email → Settings → Domains & Routes), e.g. `inbox.example.com`.

### Automatic deploys from GitHub

`.github/workflows/deploy.yml` runs the checks, applies the remote D1 migrations and deploys on every push to `main` (or by hand from the Actions tab). It writes `wrangler.production.jsonc` from repository secrets (Settings → Secrets and variables → Actions), so no deployment values live in the repo; it skips the deploy while any required secret is missing.

| Secret | Required | Value |
| --- | --- | --- |
| `CLOUDFLARE_API_TOKEN` | yes | API token with Workers Scripts: Edit, D1: Edit, Account Settings: Read, Zone: Read and Workers Routes: Edit |
| `CLOUDFLARE_ACCOUNT_ID` | yes | Your Cloudflare account id |
| `D1_DATABASE_ID` | yes | `database_id` from `wrangler d1 create` |
| `MAIL_DOMAINS` | yes | Receiving domain(s), comma-separated |
| `APP_HOSTNAME` | no | Custom domain for the web UI |

`ADMIN_USERNAME` / `ADMIN_PASSWORD` stay Worker secrets (step 4); deploys keep them. Locally, `npm run config:production` with the same variables writes the same file; it refuses to replace an existing one unless you add `-- --force`.

### Configuration

| Name | Kind | Default | Meaning |
| --- | --- | --- | --- |
| `DOMAINS` | var | — | Receiving domains; the first is the default |
| `DEFAULT_TTL_HOURS` | var | `24` | TTL when none is given |
| `MAX_TTL_HOURS` | var | `72` | Upper bound for `ttl_hours` |
| `MAX_MESSAGE_BYTES` | var | `1048576` | Larger messages are rejected |
| `ADMIN_USERNAME` | secret | — | Administrator login name |
| `ADMIN_PASSWORD` | secret | — | Administrator password |

## Users and authentication

There is no public sign-up. The administrator signs in with `ADMIN_USERNAME` / `ADMIN_PASSWORD` and creates users with an initial password under **用户管理**; users can change their password in settings. The admin can reset passwords, disable or delete users (deleting a user also deletes their mailboxes, mail and API keys).

| Who | Sees |
| --- | --- |
| Admin | Every mailbox and message, plus user management |
| User | Only the mailboxes they created (in the browser or with their API keys) and their mail |

- **Browser**: `POST /v1/auth/login` sets an `HttpOnly`, `SameSite=Lax` session cookie (7 days, `Secure` over HTTPS). Browser writes must be same-origin. Failed logins are throttled (10 per IP / 30 per account per 15 minutes). After changing `ADMIN_PASSWORD`, end existing admin sessions with `wrangler d1 execute DB --remote --command "DELETE FROM sessions WHERE user_id = 'admin'"`.
- **AI / scripts**: each user generates their own API keys on the **AI 接入** page (keys can only be managed from a signed-in browser) (`fmk_…`, shown once, stored hashed). Send `Authorization: Bearer <API key>`; the key acts as that user, for both `/v1` and `/mcp`. Disabling or deleting the user revokes the key at once.

| Method | Path | Description |
| --- | --- | --- |
| POST | `/v1/auth/login` | `{"username","password"}` → `{user}` and session cookie |
| POST | `/v1/auth/logout` | End the session |
| GET | `/v1/auth/me` | `{user: {id, username, role}}` |
| POST | `/v1/auth/password` | `{"current_password","new_password"}` (users only) |
| GET / POST | `/v1/keys` | List / create your API keys. Body: `{"name"?}` → `{id, key, …}` |
| DELETE | `/v1/keys/:id` | Revoke one of your API keys |
| GET / POST | `/v1/admin/users` | Admin: list users / create `{"username","password"}` |
| PATCH | `/v1/admin/users/:id` | Admin: `{"password"?, "disabled"?}`; ends the user's sessions |
| DELETE | `/v1/admin/users/:id` | Admin: delete a user and their data |

## REST API

All responses are JSON; errors look like `{"error": {"code": "...", "message": "..."}}`.

| Method | Path | Description |
| --- | --- | --- |
| GET | `/v1/config` | Public: domains and TTL limits |
| POST | `/v1/mailboxes` | Create a mailbox. Body: `{"domain"?, "ttl_hours"?, "permanent"?, "local_part"?}` → `{id, address, owner, expires_at, permanent, …}`. `permanent: true` makes a long-term mailbox that is never cleaned up (`expires_at` is `null`). Without `local_part` the name is random (`breeze.qpm1`); a fixed prefix from settings goes first (`liu.shop` / `liu.breeze.qpm1`); 409 `address_taken` if in use |
| GET / PUT | `/v1/settings` | Your account settings: `{"mailbox_prefix": string \| null}` |
| GET | `/v1/mailboxes` | Live mailboxes you can see (all of them for the admin) with `owner`, `message_count`, `unread_count` |
| GET | `/v1/mailboxes/:id` | One mailbox with counts |
| DELETE | `/v1/mailboxes/:id` | Delete a mailbox and its messages |
| GET | `/v1/mailboxes/:id/messages` | Message summaries, newest first. Query: `from`, `subject_contains`, `since`, `unread_only`, `limit` |
| POST | `/v1/mailboxes/:id/wait` | Long-poll for a message. Body: `{"timeout_seconds"? (≤60), "from"?, "subject_contains"?, "since"?}` → `{message, timed_out}` |
| GET | `/v1/messages` | Message summaries across all of your live mailboxes (every mailbox for the admin), newest first, each with `mailbox_id` and `to`. Query: `mailbox_id`, `from`, `subject_contains`, `since`, `unread_only`, `limit` |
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
| `create_mailbox` | `domain?`, `ttl_hours?`, `permanent?`, `local_part?` | `mailbox_id`, `address`, `expires_at` |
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
