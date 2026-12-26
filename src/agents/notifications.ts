import { EventEmitter } from "events";
import type { AgentGrant } from "./types.js";

type NotificationKind =
  | "grant-created"    // new DCR → pending grant just created
  | "grant-approved"   // operator approved
  | "grant-denied"
  | "grant-revoked"
  | "grant-expired";   // grant manager flipped an expiry during a tool call

export interface GrantChangedEvent {
  kind: NotificationKind;
  grant: AgentGrant;
  /** Monotonic sequence so SSE clients can detect gaps. */
  seq: number;
}

class NotificationBroker extends EventEmitter {
  private sequence = 0;

  /** Emit a grant-changed event. All subscribers observe synchronously. */
  emitGrantChanged(kind: NotificationKind, grant: AgentGrant): void {
    this.sequence += 1;
    this.emit("grant-changed", { kind, grant, seq: this.sequence } as GrantChangedEvent);
  }

  subscribe(listener: (ev: GrantChangedEvent) => void): () => void {
    this.on("grant-changed", listener);
    return () => { this.off("grant-changed", listener); };
  }

  /** Current sequence, for health checks and gap detection. */
  get seq(): number { return this.sequence; }
}

export const notifications = new NotificationBroker();
