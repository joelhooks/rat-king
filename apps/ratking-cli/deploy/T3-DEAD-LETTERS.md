# T3 send dead letters

A parsed `ratking send` in a T3 thread that fails before it can report a receipt leaves a review-only JSON file in `$HOME/.local/state/rats-nest/t3-dead-letters`. The command prints the failure and the file path. The directory is private and the writer publishes each file atomically with mode `0600`. A credential-shaped payload or a send using the credential override leaves metadata only. If the file cannot be saved, the failure tells the thread to keep the original message and ask its desk.

The desk can watch for new `*.json` files in each T3 host account. Watch filenames and status only; treat bodies and recipient lists as private. There is no replay command or background sender for these files. A failed CLI command is not proof that nothing arrived: transport retries use the same message ID, and an accepted send may have lost its receipt. Reconcile with the mailbox or recipient before authorizing a fresh send. Never bulk replay the directory.

T3 CLI syntax errors and preflight errors that cannot produce a complete message are reported directly; they do not create dead letters. The CLI writes these files for `send` only. The T3 MCP server also writes them for failed `ask` and `reply` calls and for dispatches interrupted during graceful shutdown. A hard kill can prevent the write.

## Thread identities

Existing bare, `mcp:` and `mcp:launch:` IDs keep their eight-hex row. Standalone IDs in any other shape, including imported threads, forks and app-owned delegated tasks, use the first 12 hex of SHA-256 over the complete ID. Raw IDs stay intact for T3 lookup. If an ID does not fit the legacy filename shape, its seat filename uses the full digest and its record binds the raw ID. Local enrollment locks the candidate row and refuses to share a name already held by a different active or retired thread. It does not silently assign the same key after a short-hash collision.

T3 gives an app-owned delegated task its own app thread and provider run. It may send as its own thread, not as its parent's name. A provider-native `thread:subagent:` ID is a child projection, not a separate Rat King identity; defer the send to the parent thread itself. Do not infer parent identity from a command ID or pass a parent name in a flag.
