import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

function dataDir() {
  return process.env.PROTONMAIL_MCP_DATA_DIR || join(homedir(), ".protonmail-mcp");
}

export function dataFile(name: string) {
  return join(dataDir(), name);
}

export function ensureDataDir() {
  mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
}
