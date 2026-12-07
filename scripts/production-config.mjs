// Writes wrangler.production.jsonc (gitignored) from wrangler.jsonc plus deployment values in env vars,
// so the public repo never holds the real database id or domains.
import { readFileSync, writeFileSync } from "node:fs";

const required = (name) => {
  const value = process.env[name]?.trim();
  if (!value) {
    console.error(`Missing environment variable ${name}`);
    process.exit(1);
  }
  return value;
};

const databaseId = required("D1_DATABASE_ID");
const mailDomains = required("MAIL_DOMAINS");
const appHostname = process.env.APP_HOSTNAME?.trim();

const source = readFileSync("wrangler.jsonc", "utf8")
  .split("\n")
  .filter((line) => !line.trim().startsWith("//"))
  .join("\n")
  .replace(/,(\s*[}\]])/g, "$1");
const config = JSON.parse(source);

config.workers_dev = true;
if (appHostname) config.routes = [{ pattern: appHostname, custom_domain: true }];
config.d1_databases = config.d1_databases.map((db) => (db.binding === "DB" ? { ...db, database_id: databaseId } : db));
config.vars = { ...config.vars, DOMAINS: mailDomains };

writeFileSync("wrangler.production.jsonc", JSON.stringify(config, null, 2) + "\n");
console.log("Wrote wrangler.production.jsonc");
