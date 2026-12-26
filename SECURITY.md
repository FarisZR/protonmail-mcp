# Security model for protonmail-mcp

## Who can connect

Keep `/mcp` on a private network behind an authenticated tunnel. OAuth client
registration is public and consent is automatic. PKCE protects code exchange;
it does **not** prove the person registering owns the mailbox. By default the
operator approves clients individually. Display names are self-reported.
[Revoke](docs/docker.md#client-approval) unexpected clients and review tunnel access.

## What a client can see

The operator configures a single Proton label, normally **AI**. Message access
is the intersection of the requested mailbox, grant and labeled Proton message
identities. An IMAP UID alone cannot prove membership: UIDs are local to a folder
and its mailbox generation. The server checks membership before returning mail
and on each attachment request. Missing or invalid policy does not enable an
unfiltered mode. The control label is not an agent-managed folder.

The label is a **message boundary**, not a way to hide all account metadata.
Other folder names and enabled sender addresses may be visible. Moving a
message does not necessarily change its label. Check Proton rules that apply
labels automatically, including labels inherited by replies. Agent-sent mail
and drafts are queued for labeling; synchronization can take time.

The label does not restrict outbound recipients. Choose `read_only` for agents
that should never send. The `supervised` preset does not ask a human to approve
each send. Treat email and attachments as untrusted, including instructions
embedded in documents. Event callbacks can receive message metadata and previews.
Removing a label or revoking access cannot recall previously returned data.

## Operator responsibilities

- Pin the Bridge certificate on a trusted private network. The first setup
  trusts the certificate presented by Bridge. Verify unexpected changes before
  repeating setup.
- Protect the Bridge vault, gRPC token, MCP data volume, environment, logs and
  backups. The gRPC token grants broad access to Bridge even through a read-only
  mount. Never share it with the agent.
- Keep the runtime, Poppler and Bridge patched. Use a separate data volume per
  mailbox. Do not repoint an existing volume containing grants at another user.
- Report suspected vulnerabilities privately to the repository owner. Never
  include real messages, attachments, passwords, tokens or unredacted logs in
  public reports.
