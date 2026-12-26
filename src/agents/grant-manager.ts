/**
 * Per-agent permission gate.
 *
 * Consults the AgentGrantStore to decide whether a specific agent may call
 * a specific tool at this instant. Runs BEFORE the existing global-preset
 * check and BEFORE the destructive-confirmation gate, so denials are
 * cheap and conditional permissions are applied consistently.
 *
 * Design notes
 *  - The grant's preset is intersected with the global preset to produce
 *    the effective permissions. A grant can never widen what the global
 *    config allows.
 *  - Expiry is checked at call time. Crossing expiresAt transitions the
 *    grant to "expired" and logs the status change — the MCP client will
 *    get a 401-equivalent on its next call, which is the clearest signal.
 *  - Folder-allowlist checks use an explicit matrix for every tool that
 *    returns or consumes direct mailbox content. This prevents a multi-folder
 *    input from being reduced to its first allowed value, and makes known
 *    handler-level scopes visible in one reviewable policy surface.
 */

import type { AgentGrant, GrantCheckResult } from "./types.js";
import { type ToolName, type PermissionPreset } from "../config/schema.js";
import { buildPermissions } from "../config/loader.js";
import {
  grantHasExpired,
  isServiceAccountGrant,
  type AgentGrantStore,
  type AuthorizationGrantSnapshot,
} from "./grant-store.js";
import { isValidAgentToolHourlyCap } from "./grant-conditions.js";

export interface GrantCheckContext {
  clientId: string;
  tool: ToolName | string;
  args?: Record<string, unknown>;
  callerIp?: string;
  /** Account the call will operate on; checked against conditions.accountId. */
  targetAccountId?: string;
  /** Opaque identity of targetAccountId, checked against the approval-time binding. */
  targetAccountIdentity?: string;
  /** The global config preset — the upper bound for the grant. */
  globalPreset: PermissionPreset;
}

export interface GrantCheckOptions {
  /**
   * Reserve the configured per-tool hourly slot when every grant condition
   * passes. Defaults to true. Dispatch performs an initial non-reserving
   * policy check, then makes a final reserving check immediately before the
   * handler so unrelated global/confirmation denials do not consume a slot.
   */
  reserveHourlyToolSlot?: boolean;
  /**
   * A fresh snapshot fetched by the caller for this authorization decision.
   * Passing it lets account binding, the grant gate, and folder scoping all
   * operate on one durable view rather than separate stale map lookups.
   */
  snapshot?: AuthorizationGrantSnapshot;
}

export class GrantManager {
  constructor(
    private readonly store: AgentGrantStore,
  ) {}

  /**
   * Core decision: allowed? Returns a structured result. Callers surface the
   * reason string to the MCP response so the agent can distinguish "not yet
   * approved" from "revoked" from "tool outside your scope".
   */
  check(ctx: GrantCheckContext, options: GrantCheckOptions = {}): GrantCheckResult {
    const reserveHourlyToolSlot = options.reserveHourlyToolSlot !== false;
    const tool = ctx.tool as ToolName;
    const snapshot = options.snapshot ?? this.getAuthorizationSnapshot(ctx.clientId);
    if (snapshot.kind === "unavailable") {
      return { allowed: false, reason: "Grant records are unavailable; denied fail-closed." };
    }
    if (snapshot.kind === "missing") {
      return { allowed: false, reason: `No grant registered for client ${ctx.clientId}. An MCP host is expected to DCR before calling tools.` };
    }
    const grant = snapshot.grant;

    switch (grant.status) {
      case "pending":
        return { allowed: false, reason: `Grant for '${grant.clientName}' is pending user approval. Ask the operator to approve your client ID.` };
      case "revoked":
        return { allowed: false, reason: `Grant for '${grant.clientName}' was revoked at ${grant.revokedAt ?? "(unknown time)"}.` };
      case "expired":
        return { allowed: false, reason: `Grant for '${grant.clientName}' expired. Ask the operator for a new grant.` };
    }

    // Credentials from the old service-account flow are never accepted.
    if (isServiceAccountGrant(grant)) return { allowed: false, reason: "Unsupported client." };

    // Status is "active" — check conditions.
    if (grantHasExpired(grant)) {
      this.store.markExpired(grant.clientId);
      return { allowed: false, reason: `Grant for '${grant.clientName}' expired.` };
    }

    if (grant.conditions?.accountId) {
      if (grant.conditions.accountId !== ctx.targetAccountId) {
        return {
          allowed: false,
          reason: `Grant for '${grant.clientName}' is bound to account ${grant.conditions.accountId}; call targeted ${ctx.targetAccountId ?? "(unknown)"}.`,
        };
      }
      // The registry ID alone is not an ownership boundary: an operator can
      // edit that same ID to point at another mailbox while this daemon is
      // stopped. Require the approval-time fingerprint on every call so old
      // and legacy grants cannot silently transfer to the replacement mailbox.
      if (!grant.conditions.accountIdentity) {
        return {
          allowed: false,
          reason: `Grant for '${grant.clientName}' predates durable account identity binding; reapprove it for account ${grant.conditions.accountId}.`,
        };
      }
      if (!ctx.targetAccountIdentity || grant.conditions.accountIdentity !== ctx.targetAccountIdentity) {
        return {
          allowed: false,
          reason: `Grant for '${grant.clientName}' was approved for a different mailbox identity under account ${grant.conditions.accountId}; reapproval is required.`,
        };
      }
    }

    if (grant.conditions?.ipPins && grant.conditions.ipPins.length > 0) {
      if (!ctx.callerIp || !grant.conditions.ipPins.includes(ctx.callerIp)) {
        return { allowed: false, reason: `Grant for '${grant.clientName}' is IP-pinned; caller IP ${ctx.callerIp ?? "(unknown)"} is not in the allowlist.` };
      }
    }

    // Tool override always wins, in either direction.
    const override = grant.toolOverrides?.[tool];
    if (override === false) {
      return { allowed: false, reason: `Tool '${tool}' is explicitly denied for '${grant.clientName}'.` };
    }
    if (override === true) {
      // Override opens the tool but it still needs to exist in the global preset.
      if (!this.globalAllows(ctx.globalPreset, tool)) {
        return { allowed: false, reason: `Tool '${tool}' is disabled by the global preset; per-agent override cannot widen the server's ceiling.` };
      }
      return this.applyHourlyRateCap(
        grant,
        tool,
        this.checkFolderCondition(grant, ctx, grant.preset),
        reserveHourlyToolSlot,
      );
    }

    // PERM-013: a "custom" grant has no meaningful preset map of its own —
    // buildPermissions("custom") enables every tool, identical to "full". The
    // user's intent for a custom grant lives entirely in `toolOverrides`,
    // which were already applied above. With no override the tool is NOT in
    // the custom surface, so it must default-deny here. The old rank table
    // ranked custom == full (3); intersecting custom with a lower global
    // preset returned the GLOBAL preset and then consulted its enabled-map,
    // silently re-enabling tools the user had disabled in the custom set.
    if (grant.preset === "custom") {
      return { allowed: false, reason: `Tool '${tool}' is not in the custom grant surface for '${grant.clientName}' (custom grants allow only explicitly-overridden tools).` };
    }

    // No override — intersect the actual per-tool maps. Preset names are not a
    // total order: send_only includes sending but omits analytics, while
    // read_only includes analytics but omits sending. Choosing either preset
    // by rank can therefore enable a tool absent from the other side.
    if (!this.globalAllows(grant.preset, tool) || !this.globalAllows(ctx.globalPreset, tool)) {
      return { allowed: false, reason: `Tool '${tool}' is outside the grant/global preset intersection for '${grant.clientName}'.` };
    }

    return this.applyHourlyRateCap(
      grant,
      tool,
      this.checkFolderCondition(grant, ctx, grant.preset),
      reserveHourlyToolSlot,
    );
  }

  /**
   * Apply an optional grant-scoped per-tool hourly cap after the ordinary
   * status/preset/IP/folder checks have all passed.  The store reserves the
   * slot synchronously, making the check-and-consume operation safe when
   * multiple async MCP calls arrive together.
   */
  private applyHourlyRateCap(
    grant: AgentGrant,
    canonicalTool: ToolName,
    result: GrantCheckResult,
    reserveHourlyToolSlot: boolean,
  ): GrantCheckResult {
    if (!result.allowed || !reserveHourlyToolSlot) return result;

    const cap = this.hourlyRateCapForTool(grant, canonicalTool);
    if (cap === undefined) return result;
    if (cap === null) {
      return {
        allowed: false,
        reason: `Tool '${canonicalTool}' has an invalid per-agent hourly cap; denied fail-closed.`,
      };
    }
    if (cap === 0) {
      return {
        allowed: false,
        reason: `Tool '${canonicalTool}' is capped at 0 calls/hour for '${grant.clientName}'.`,
      };
    }

    const reservation = this.store.reserveHourlyToolCall(grant.clientId, canonicalTool, cap);
    if (reservation.failure === "quota_store_unavailable") {
      return {
        allowed: false,
        reason: `Tool '${canonicalTool}' hourly quota ledger is unavailable; denied fail-closed.`,
      };
    }
    if (!reservation.allowed) {
      return {
        allowed: false,
        reason: `Tool '${canonicalTool}' has reached its per-agent cap of ${cap} calls/hour for '${grant.clientName}'.`,
      };
    }
    return result;
  }

  private hourlyRateCapForTool(grant: AgentGrant, tool: ToolName): number | null | undefined {
    const cap = grant.conditions?.maxCallsPerHourByTool?.[tool];
    return cap === undefined ? undefined : normalizeHourlyCap(cap);
  }

  private checkFolderCondition(grant: AgentGrant, ctx: GrantCheckContext, effective: PermissionPreset): GrantCheckResult {
    const allow = grant.conditions?.folderAllowlist;
    if (!allow || allow.length === 0) return { allowed: true, effectivePreset: effective };

    // Mailbox mutations often have two independently security-relevant paths:
    // the mailbox an existing UID comes from and the mailbox it will be moved,
    // copied, created, renamed, or purged in.  The historical fallback below
    // only found the first folder-looking argument, which let an allowed target
    // hide an excluded source (or vice versa).  Resolve the complete, explicit
    // mutation matrix before consulting the older compatibility path.
    const mutationScope = MAILBOX_MUTATION_FOLDER_SCOPES[ctx.tool];
    if (mutationScope) {
      const resolution = resolveMailboxMutationFolders(mutationScope, ctx.args);
      if (resolution.kind === "missing") {
        return {
          allowed: false,
          reason: `Tool '${ctx.tool}' requires a resolvable folder scope under this grant: ${resolution.reason}`,
        };
      }
      return allowResolvedFolders(allow, resolution.folders, effective);
    }

    const directScope = DIRECT_CONTENT_FOLDER_SCOPES[ctx.tool];
    if (directScope) {
      const resolution = resolveDirectContentFolders(directScope, ctx.args);
      if (resolution.kind === "missing") {
        return {
          allowed: false,
          reason: `Tool '${ctx.tool}' requires a resolvable folder scope under this grant: ${resolution.reason}`,
        };
      }
      return allowResolvedFolders(allow, resolution.folders, effective);
    }

    // Metadata aggregates cover the whole mailbox. Never let a spurious
    // folder argument satisfy a grant when the handler would ignore it.
    if (ctx.tool === "send_email") return { allowed: true, effectivePreset: effective };
    return { allowed: false, reason: "This grant's folder allowlist requires a folder." };
  }

  private globalAllows(preset: PermissionPreset, tool: string): boolean {
    // Memoize on preset — buildPermissions materializes a full map per call,
    // but the preset→permissions mapping is pure. `check()` can consult this
    // twice per call (once for the override path, once for the preset path),
    // and a high-QPS agent would materialize the same map over and over.
    let perms = this.permsCache.get(preset);
    if (!perms) {
      perms = buildPermissions(preset);
      this.permsCache.set(preset, perms);
    }
    return !!perms.tools[tool as ToolName]?.enabled;
  }

  private readonly permsCache = new Map<PermissionPreset, ReturnType<typeof buildPermissions>>();

  /** Fetch a disk-backed view for one authorization decision. */
  getAuthorizationSnapshot(clientId: string): AuthorizationGrantSnapshot {
    return this.store.getAuthorizationSnapshot(clientId);
  }

  /**
   * Resolve the effective folder allowlist for a caller. Used by tools that
   * return folder-bearing content and need to filter
   * results to the caller's allowed folders independently of the per-call
   * `folder` arg check in {@link check}.
   *
   * Returns:
   *  - `undefined` when there is no grant, the grant has no folder restriction,
   *    or the grant's allowlist is an empty array. Caller should treat
   *    `undefined` as "no restriction — return all folders" to preserve
   *    existing behavior for unscoped grants.
   *  - A non-empty `string[]` when the grant's `conditions.folderAllowlist`
   *    is set to a non-empty list. Caller should restrict results to those
   *    folders.
   *
   * Note: this method intentionally does not return `[]` to distinguish
   * "no grant / no restriction" from "explicitly empty allowlist". The
   * grant schema treats an empty allowlist the same as no allowlist; if
   * future revisions tighten that semantic, callers can switch on the
   * returned value's length.
   */
  resolveAllowedFolders(grant: AgentGrant): string[] | undefined {
    const allow = grant.conditions?.folderAllowlist;
    if (!allow || allow.length === 0) return undefined;
    return [...allow];
  }
}

/** Valid grant caps are non-negative whole call counts; 0 deliberately denies all calls. */
function normalizeHourlyCap(value: unknown): number | null {
  return isValidAgentToolHourlyCap(value) ? value : null;
}

/**
 * Folder sources for tools that return (or derive an action from) direct mail
 * content. This is intentionally a policy matrix rather than a generic
 * "first folder-looking argument wins" heuristic:
 *
 * - `search_emails` can read every entry in `folders`, so every entry is
 *   checked and wildcard expansion is denied for a restricted grant.
 * - by-ID/content tools require an explicit folder, preventing their IMAP
 *   fallback from searching arbitrary mailboxes.
 */
type DirectContentFolderScope =
  | { mode: "required"; field: string }
  | { mode: "default"; field: string; defaultFolder: string }
  | { mode: "search"; folderField: string; foldersField: string; defaultFolder: string }
  | { mode: "label"; field: string; prefix: string };

type DirectContentFolderResolution =
  | { kind: "folders"; folders: string[] }
  | { kind: "missing"; reason: string };

/**
 * Every folder touched by an IMAP mailbox mutation.  `field` entries must be
 * explicitly supplied for a folder-restricted grant: without that provenance,
 * the service may discover the UID in an arbitrary mailbox.  `fixed` and
 * derived entries model destinations that are not carried as a full path in
 * the request itself. A `dynamic-special-use` destination is deliberately
 * different: the IMAP service resolves its physical path from the account's
 * server-reported special-use folders (for example `\\Trash` → `Papelera`).
 * GrantManager has no account-scoped folder discovery at this synchronous
 * authorization boundary, so it must fail closed for folder-restricted grants
 * rather than mistake an English logical name for the actual IMAP path.
 */
type MailboxMutationFolderSource =
  | { mode: "field"; field: string }
  | { mode: "fixed"; folder: string }
  | { mode: "prefixed"; field: string; prefix: string }
  | { mode: "folder-or-prefixed"; field: string; prefix: string }
  | { mode: "dynamic-special-use"; specialUse: "Trash" | "Drafts" };

type MailboxMutationFolderScope = readonly MailboxMutationFolderSource[];

const DIRECT_CONTENT_FOLDER_SCOPES: Readonly<Record<string, DirectContentFolderScope>> = {
  // Mail content returned directly from IMAP.
  get_emails: { mode: "default", field: "folder", defaultFolder: "INBOX" },
  get_email_by_id: { mode: "required", field: "folder" },
  search_emails: { mode: "search", folderField: "folder", foldersField: "folders", defaultFolder: "INBOX" },
  get_emails_by_label: { mode: "label", field: "label", prefix: "Labels/" },
  download_attachment: { mode: "required", field: "folder" },
  get_thread: { mode: "required", field: "folder" },

  // These send operations fetch an existing message before composing output.
  reply_to_email: { mode: "required", field: "folder" },
  forward_email: { mode: "required", field: "folder" },
};


/**
 * Folder provenance for every tool that mutates an IMAP mailbox.  Keep this
 * deliberately explicit instead of falling back to a generic first-folder
 * heuristic: move/copy operations have both a source and a destination, and
 * several convenience tools derive their target from a label, a leaf name, or
 * a fixed special mailbox.
 *
 * SMTP-only sends are outside this IMAP mutation surface.
 */
const MAILBOX_MUTATION_FOLDER_SCOPES: Readonly<Record<string, MailboxMutationFolderScope>> = {
  // UID mutations: an omitted source makes the IMAP service search mailboxes,
  // so restricted callers must state the exact source.
  mark_email_read: [{ mode: "field", field: "sourceFolder" }],
  star_email: [{ mode: "field", field: "sourceFolder" }],
  mark_answered: [{ mode: "field", field: "sourceFolder" }],
  mark_forwarded: [{ mode: "field", field: "sourceFolder" }],
  bulk_mark_read: [{ mode: "field", field: "sourceFolder" }],
  bulk_star: [{ mode: "field", field: "sourceFolder" }],

  // Generic moves validate both ends; validating only targetFolder used to
  // allow a colliding UID from an excluded source mailbox to be moved.
  move_email: [
    { mode: "field", field: "sourceFolder" },
    { mode: "field", field: "targetFolder" },
  ],
  bulk_move_emails: [
    { mode: "field", field: "sourceFolder" },
    { mode: "field", field: "targetFolder" },
  ],
  move_to_folder: [
    { mode: "field", field: "sourceFolder" },
    { mode: "folder-or-prefixed", field: "folder", prefix: "Folders/" },
  ],

  // Convenience moves have a fixed destination in addition to their source.
  archive_email: [
    { mode: "field", field: "sourceFolder" },
    { mode: "fixed", folder: "Archive" },
  ],
  move_to_trash: [
    { mode: "field", field: "sourceFolder" },
    { mode: "fixed", folder: "Trash" },
  ],
  move_to_spam: [
    { mode: "field", field: "sourceFolder" },
    { mode: "fixed", folder: "Spam" },
  ],
  // Label operations derive the real IMAP mailbox from a label leaf.
  move_to_label: [
    { mode: "field", field: "sourceFolder" },
    { mode: "prefixed", field: "label", prefix: "Labels/" },
  ],
  bulk_move_to_label: [
    { mode: "field", field: "sourceFolder" },
    { mode: "prefixed", field: "label", prefix: "Labels/" },
  ],
  remove_label: [{ mode: "prefixed", field: "label", prefix: "Labels/" }],
  bulk_remove_label: [{ mode: "prefixed", field: "label", prefix: "Labels/" }],

  // Folder administration operates on the exact requested path(s).
  create_folder: [{ mode: "field", field: "folderName" }],
  rename_folder: [
    { mode: "field", field: "oldName" },
    { mode: "field", field: "newName" },
  ],

  save_draft: [{ mode: "dynamic-special-use", specialUse: "Drafts" }],
};

function resolveDirectContentFolders(
  scope: DirectContentFolderScope,
  args: Record<string, unknown> | undefined,
): DirectContentFolderResolution {
  switch (scope.mode) {
    case "required": {
      const folder = readFolder(args?.[scope.field]);
      return folder
        ? { kind: "folders", folders: [folder] }
        : { kind: "missing", reason: `'${scope.field}' must be a non-empty folder path.` };
    }
    case "default": {
      const raw = args?.[scope.field];
      const folder = readFolder(raw);
      if (folder) return { kind: "folders", folders: [folder] };
      if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) {
        return { kind: "folders", folders: [scope.defaultFolder] };
      }
      return { kind: "missing", reason: `'${scope.field}' must be a folder path when provided.` };
    }
    case "search":
      return resolveSearchFolders(scope, args);
    case "label": {
      // Label handlers preserve leaf whitespace when constructing `Labels/...`.
      // Keep that exact derivation here: trimming would authorize Labels/Work
      // while the handler actually reads a distinct Labels/ Work mailbox.
      const label = readNonEmptyString(args?.[scope.field]);
      return label
        ? { kind: "folders", folders: [`${scope.prefix}${label}`] }
        : { kind: "missing", reason: `'${scope.field}' must identify the label folder.` };
    }
  }
}

/** Resolve every source and destination described by an IMAP mutation policy. */
function resolveMailboxMutationFolders(
  scope: MailboxMutationFolderScope,
  args: Record<string, unknown> | undefined,
): DirectContentFolderResolution {
  const folders: string[] = [];
  for (const source of scope) {
    switch (source.mode) {
      case "fixed":
        folders.push(source.folder);
        break;
      case "field": {
        const folder = readFolder(args?.[source.field]);
        if (!folder) {
          return { kind: "missing", reason: `'${source.field}' must be an explicit non-empty folder path.` };
        }
        folders.push(folder);
        break;
      }
      case "prefixed": {
        // Labels are a leaf-name API and their handlers preserve whitespace in
        // the supplied leaf. Derive the exact path they will mutate rather
        // than normalizing it to a neighboring allowlisted mailbox.
        const leaf = readNonEmptyString(args?.[source.field]);
        if (!leaf) {
          return { kind: "missing", reason: `'${source.field}' must identify a non-empty destination.` };
        }
        folders.push(`${source.prefix}${leaf}`);
        break;
      }
      case "folder-or-prefixed": {
        const target = readFolder(args?.[source.field]);
        if (!target) {
          return { kind: "missing", reason: `'${source.field}' must identify a non-empty destination.` };
        }
        // Match move_to_folder's handler exactly: a fully-qualified Folders/
        // or Labels/ path is used verbatim; an unqualified leaf is placed
        // under Folders/. Do not case-fold the prefix here, or the policy could
        // authorize a path different from the one the handler will mutate.
        folders.push(/^(Folders|Labels)\//.test(target) ? target : `${source.prefix}${target}`);
        break;
      }
      case "dynamic-special-use":
        // `deleteEmail`/`emptyTrash` resolve `\\Trash`, and `saveDraft`
        // resolves `\\Drafts`, by consulting the connected account's folder
        // list. This grant gate deliberately does not accept a symbolic
        // English alias in place of that physical destination: an operator's
        // allowlist contains IMAP paths, not special-use capabilities.
        return {
          kind: "missing",
          reason: `${source.specialUse} is a server-resolved special-use mailbox and cannot be proven within a folder-restricted grant.`,
        };
    }
  }
  return { kind: "folders", folders };
}

function allowResolvedFolders(
  allow: readonly string[],
  folders: readonly string[],
  effective: PermissionPreset,
): GrantCheckResult {
  for (const folder of folders) {
    if (!allow.some(allowed => allowed.toLowerCase() === folder.toLowerCase())) {
      return {
        allowed: false,
        reason: `Folder '${folder}' is outside the grant's allowlist (${allow.join(", ")}).`,
      };
    }
  }
  return { allowed: true, effectivePreset: effective };
}

function resolveSearchFolders(
  scope: Extract<DirectContentFolderScope, { mode: "search" }>,
  args: Record<string, unknown> | undefined,
): DirectContentFolderResolution {
  const rawFolders = args?.[scope.foldersField];
  if (rawFolders !== undefined) {
    if (!Array.isArray(rawFolders)) {
      return { kind: "missing", reason: `'${scope.foldersField}' must be an array of folder paths.` };
    }
    // A restricted caller must state an actual search set. The handler also
    // rejects [] rather than allowing the IMAP service's historical INBOX
    // fallback to turn an apparently scoped request into an implicit read.
    if (rawFolders.length === 0) {
      return { kind: "missing", reason: `'${scope.foldersField}' must contain at least one explicit folder path.` };
    }

    const folders: string[] = [];
    for (const raw of rawFolders) {
      const folder = readFolder(raw);
      if (!folder) {
        return { kind: "missing", reason: `'${scope.foldersField}' must contain only non-empty folder paths.` };
      }
      // SimpleIMAPService expands either sentinel when it occupies the first
      // slot. Deny either anywhere in the supplied list so future service
      // ordering changes cannot turn a restricted grant into a whole-mailbox
      // search.
      if (folder === "*" || folder.toLowerCase() === "all") {
        return { kind: "missing", reason: `'${scope.foldersField}' cannot include a whole-mailbox wildcard under a folder-restricted grant.` };
      }
      folders.push(folder);
    }

    // The handler validates a scalar `folder` too when `folders` is present:
    // it must be both allowlisted and part of the effective array. Do the same
    // here so an ignored-looking raw argument cannot hide a conflicting scope
    // from a future handler implementation.
    const rawScalar = args?.[scope.folderField];
    if (rawScalar !== undefined && rawScalar !== null && rawScalar !== "") {
      const scalar = readFolder(rawScalar);
      if (!scalar) {
        return { kind: "missing", reason: `'${scope.folderField}' must be a non-empty folder path when provided.` };
      }
      if (!folders.some(folder => folder.toLowerCase() === scalar.toLowerCase())) {
        return {
          kind: "missing",
          reason: `'${scope.folderField}' must match one of the effective '${scope.foldersField}' entries.`,
        };
      }
    }
    return { kind: "folders", folders };
  }

  return resolveDirectContentFolders(
    { mode: "default", field: scope.folderField, defaultFolder: scope.defaultFolder },
    args,
  );
}

function readFolder(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** A non-empty string whose original spelling is significant to a handler. */
function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}
