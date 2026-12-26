import * as actions from "./actions.js";
import * as drafts from "./drafts.js";
import * as folders from "./folders.js";
import * as reading from "./reading.js";
import * as sending from "./sending.js";
import { DESTRUCTIVE_TOOLS, MOVE_TOOLS_WITH_DESTRUCTIVE_TARGET } from "../config/schema.js";
import { labelToolVisible } from "../security/label-access.js";
import type { ToolDef, ToolHandler } from "./types.js";

const modules = [reading, sending, drafts, folders, actions];
const handlers = new Map<string, ToolHandler>();
const defs: ToolDef[] = [];
for (const mod of modules) {
  for (const def of mod.defs) {
    if (!labelToolVisible(def.name) || !Object.hasOwn(mod.handlers, def.name) || handlers.has(def.name)) {
      throw new Error("Unreviewed or duplicate tool: " + def.name);
    }
    handlers.set(def.name, mod.handlers[def.name]);
    const schema = def.inputSchema as { properties: Record<string, unknown> };
    if (DESTRUCTIVE_TOOLS.has(def.name) || MOVE_TOOLS_WITH_DESTRUCTIVE_TARGET.has(def.name)) {
      schema.properties.confirmed = { type: "boolean", description: "Confirm a user-approved move to Trash or Spam." };
    }
    defs.push(def);
  }
}

export const allToolDefs = () => defs;
export const handlerFor = (name: string) => handlers.get(name);
