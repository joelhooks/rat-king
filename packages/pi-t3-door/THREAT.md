# T3 countersign threat model

A T3 `user` label proves nothing about the sender. A holder of a T3 operate token can submit normal-looking text. The door still records every bridged turn as unverified. Only an explicit, action-scoped approval request may start a countersign; ordinary chat stays one step.

## What the verifier checks

- Use the phone's public DID document from the authenticated mailbox registry and compare its signing method to the desk's pairing receipt. A change refuses approval. Neither a P-256 key nor an iOS lease label attests hardware custody. Pair on the intended physical phone through a trusted operator channel before enabling the path.
- Re-read the exact admitted ask and reply from the mailbox, with their server admission times. A local copy of a signed ask is not sufficient. The reply signs the ask's DID and message ID, not its body. A process with the desk signing key could sign a replacement ask under the same ID, but it cannot change the mailbox's existing admission.
- Verify both envelope signatures, the exact reply reference and recipient, and the explicit `yes` in the signed reply body. The ask shows the action first, with the T3 message and thread IDs, hash of the exact UTF-8 text and a 15-minute deadline. The mailbox must have admitted the reply before that deadline. Approval covers only the displayed action, not any other statement in the T3 turn.
- The ledger binds the result to the acknowledged Pi entry and consumes the reply once in the same transaction. Its stored evidence is not approval on its own. A consumer must re-verify the evidence and honor the original one-use fence. It must never trust a bare `verified` flag.

## What this does not cover

An unlocked or compromised phone, a compromised mailbox or operator allowed to register a new phone document, and a party who can replace the trusted verifier, its configuration or its replay ledger. If the threat includes arbitrary code execution as the OS user who owns those files, move verification and replay state out of that user's custody. File permissions and in-process crypto do not defend against the owning user.

## Current boundary

This packet implements the verifier and durable replay fence with an isolated synthetic phone. The live door has no countersign tool or admission-read adapter wired, and no consumer honors the ledger or stamps a Pi transcript entry. A plaintext ask and a plaintext reply are the only supported envelope format here. Do not send customer data through it. Before enabling the tool, add authoritative admission reads for both messages and verifiable handling of encrypted asks, then wire the read-time consumer and confirm the physical pairing. Until then, all T3 turns are unverified.
