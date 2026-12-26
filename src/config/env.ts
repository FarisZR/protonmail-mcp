/** Prefer the current name, including explicit empty values. Existing containers
 * can keep their environment until their next configuration change. */
export function option(key: string, env = process.env): string | undefined {
  return env["PROTONMAIL_MCP_" + key] ?? env["MAILPOUCH_" + key];
}
