-- Per-account settings that also apply to API and MCP callers.
CREATE TABLE IF NOT EXISTS user_settings (
  user_id TEXT PRIMARY KEY,
  mailbox_prefix TEXT
);
