import { applyD1Migrations, env } from "cloudflare:test";
import { sha256Hex } from "../src/util";
import { KEY, OTHER_KEY } from "./helpers";

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

const now = Date.now();
for (const [id, name, key] of [["u_alice", "alice", KEY], ["u_bob", "bob", OTHER_KEY]]) {
  await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO users (id, username, password_hash, created_at) VALUES (?, ?, 'unset', ?)").bind(id, name, now),
    env.DB.prepare("INSERT OR IGNORE INTO api_keys (id, user_id, name, key_hash, prefix, created_at) VALUES (?, ?, 'test', ?, ?, ?)")
      .bind("k_" + name, id, await sha256Hex(key), key.slice(0, 10), now),
  ]);
}
