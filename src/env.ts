export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  DOMAINS: string;
  DEFAULT_TTL_HOURS?: string;
  MAX_TTL_HOURS?: string;
  MAX_MESSAGE_BYTES?: string;
  ADMIN_USERNAME?: string;
  ADMIN_PASSWORD?: string;
}

export interface Config {
  domains: string[];
  defaultTtlHours: number;
  maxTtlHours: number;
  maxMessageBytes: number;
}

function positive(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function getConfig(env: Env): Config {
  const domains = (env.DOMAINS || "")
    .split(",")
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
  const maxTtlHours = positive(env.MAX_TTL_HOURS, 72);
  return {
    domains,
    maxTtlHours,
    defaultTtlHours: Math.min(positive(env.DEFAULT_TTL_HOURS, 24), maxTtlHours),
    maxMessageBytes: positive(env.MAX_MESSAGE_BYTES, 1024 * 1024),
  };
}
