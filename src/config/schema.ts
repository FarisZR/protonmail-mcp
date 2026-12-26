export const READ_TOOLS = [
  "get_emails", "get_email_by_id", "search_emails", "get_unread_count",
  "list_labels", "get_emails_by_label", "download_attachment", "get_thread", "get_folders",
] as const;
export const SEND_TOOLS = ["send_email", "reply_to_email", "forward_email"] as const;
export const ALL_TOOLS = [
  ...READ_TOOLS, ...SEND_TOOLS, "save_draft", "create_folder", "rename_folder",
  "mark_email_read", "star_email", "mark_answered", "mark_forwarded", "move_email", "archive_email",
  "move_to_trash", "move_to_spam", "move_to_folder", "bulk_mark_read", "bulk_star", "bulk_move_emails",
  "move_to_label", "bulk_move_to_label", "remove_label", "bulk_remove_label",
] as const;

export type ToolName = (typeof ALL_TOOLS)[number];

export type RateLimitWindow = 'second' | 'minute' | 'hour' | 'day';

export interface ToolPermission {
  /** Whether the tool can be called at all */
  enabled: boolean;
  /** Max calls within the rateLimitWindow. null = unlimited. */
  rateLimit: number | null;
  /** Rolling window for rateLimit enforcement. Defaults to 'hour' when absent. */
  rateLimitWindow?: RateLimitWindow;
}

export const PERMISSION_PRESETS = ["full", "read_only", "supervised", "send_only", "custom"] as const;
export type PermissionPreset = typeof PERMISSION_PRESETS[number];

export interface ServerPermissions {
  preset: PermissionPreset;
  tools: Record<ToolName, ToolPermission>;
}
export const BRIDGE_MIN_VERSION = "3.22.0";
export interface ResponseLimits {
  /** Maximum serialized JSON or text block size, in bytes. */
  maxResponseBytes: number;
  /** Max email body length (chars) returned by get_email_by_id before truncation (default 500 000). */
  maxEmailBodyChars: number;
  /** Max email summaries returned by get_emails / search_emails per call (default 50). */
  maxEmailListResults: number;
  /** Max base64-encoded chunk size in bytes for download_attachment (default 600 000). */
  maxAttachmentBytes: number;
  /** Log a warning when a response exceeds 80 % of maxResponseBytes (default true). */
  warnOnLargeResponse: boolean;
}

export const DEFAULT_RESPONSE_LIMITS: ResponseLimits = {
  maxResponseBytes:    900 * 1024,   // 900 KB
  maxEmailBodyChars:   500_000,
  maxEmailListResults: 50,
  maxAttachmentBytes:  600_000,      // ~440 KB raw → ~600 KB base64
  warnOnLargeResponse: true,
};

export const DESTRUCTIVE_TOOLS = new Set(["move_to_trash", "move_to_spam"]);
export const MOVE_TOOLS_WITH_DESTRUCTIVE_TARGET = new Set(["move_email", "bulk_move_emails"]);
export const DESTRUCTIVE_DESTINATIONS = new Set(["trash", "spam"]);
