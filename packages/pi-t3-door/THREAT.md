# T3 countersign threat model

A T3 `user` label proves nothing about the sender. A holder of a T3 operate token can submit normal-looking text. The door still records every bridged turn as unverified. Only an explicit, action-scoped approval request may start a countersign; ordinary chat stays one step.

## What the verifier checks

- Use the phone's public DID document from the authenticated mailbox registry and compare its signing method to the desk's pairing receipt. A change refuses approval. Neither a P-256 key nor an iOS lease label attests hardware custody. Pair on the intended physical phone through a trusted operator channel before enabling the path.
- Re-read the exact admitted ask and reply from the mailbox, with their server admission times. A local copy of a signed ask is not sufficient. The reply signs the ask's DID and message ID, not its body. A process with the desk signing key could sign a replacement ask under the same ID, but it cannot change the mailbox's existing admission.
- Verify both envelope signatures, the exact reply reference and recipient, and the explicit `yes` in the signed reply body. The ask shows the action first, with the T3 message and thread IDs, hash of the exact UTF-8 text and a 15-minute deadline. The mailbox must have admitted the reply before that deadline. Approval covers only the displayed action, not any other statement in the T3 turn.
- The ledger binds the result to the acknowledged Pi entry and consumes the reply once in the same transaction. Its stored evidence is not approval on its own. A consumer must re-verify the evidence and honor the original one-use fence. It must never trust a bare `verified` flag.

## What the phone shows and signs

The ask has exactly `body`, `from`, `kind: "ask"` and `summary` in canonical JSON. `summary` is the action; the first line of `body` repeats it. Unknown fields and noncanonical JSON, including repeated keys, refuse. This keeps the ask on the plain message path: `apps/ios/Sources/App/InboxStore.swift:37–39` and `apps/ios/Sources/Protocol/DeskRecord.swift:17–19` select a record only with its discriminator. Without one, `apps/ios/Sources/App/Conversations.swift:76–86` and `apps/ios/Sources/App/InboxThreads.swift:121–136` use `MessageText` for the body and summary (`apps/ios/Sources/Protocol/Traffic.swift:9–17`). `apps/ios/Sources/App/MessageFold.swift:22–33,101–117` renders the full body when expanded. A reply can be sent while the ask is still folded: the card starts collapsed (`MessageFold.swift:76–85`), and `ConversationsView.swift:217–219,243–245,325–345` selects the target and sends without checking expansion. The signature does not prove someone read the action.

For a typed `yes` with no custom summary, the app emits sorted `{"body":"yes","from":"<name>","summary":"yes"}`, or raw `yes` if no name can be rendered (`apps/ios/Sources/Protocol/Traffic.swift:23–47`). `apps/ios/Sources/App/InboxStore.swift:570–576,598–603` puts `replyTo` in the signed payload. The verifier accepts only those two forms. Canonical JSON requires `summary: "yes"` and no `kind` or extra fields. Neither a summary alone nor other text can approve.

The server admission clock may precede the desk clock by up to five seconds. The reply must still arrive no earlier than the admitted ask and strictly before 15 minutes from the earlier of ask admission and desk issuance. The tolerance never extends the deadline.

## Fold budget and activation

The action cap is 48 UTF-16 code units. A root ask uses 40 pt of horizontal padding (`ConversationsView.swift:234,281,285`). At a conservative 320 pt default-text layout, budget 8 pt per column, then reserve two of the resulting 35 columns. With 33 columns, two widths minus an 18-character fold suffix gives 48. If a word boundary forces a third line, the first pair already uses at least one width, leaving room on the third line for the suffix. Only one ASCII space is allowed between words; other separators, controls and invisible fillers refuse. This is a fold budget, not a guarantee about all rendered glyphs or display settings.

Before activating, check the whole action fits on Joel's paired iPhone at his actual text size. If it clips, do not activate. A separate follow-up after Slice 3 will render approval asks fully unfolded above the composer. Until that build is installed, the preview guarantee depends on the cap and the phone's display settings.

## Wire and local privacy

- **On the wire:** Encrypt an ask to `joel-iphone` if the action names a customer or carries customer data. Require the paired phone's verified agreement key and verifiable opening; refuse instead of falling back to plaintext. Sign all other asks and send them as plaintext.
- **Local storage:** The action may appear in Pi tool arguments, the private Pi transcript, and the proof ledger. Keep those under Joel-only permissions and follow the existing transcript backup rules. Keep the proof DB at `0600` inside the `0700` state directory. These modes protect against other OS users, not a process running as the owner.
- **Process arguments and message content:** Never pass the action in OS command-line arguments (`argv`). Use stdin or an owner-only file. State only what is being approved, with the names and amounts needed to identify the action. Do not paste customer records.

For an encrypted ask, keep the fresh, one-use encapsulation seed and original signed inner bytes only in the protected ledger, for as long as the proof is retained. The seed opens that one ciphertext, whose plaintext is already held there. Retaining it allows the verifier to reproduce the admitted ciphertext with the paired phone's verified agreement key on every recheck. A host-signed receipt would not strengthen custody. Never put the seed in a transcript, process arguments, or logs; resend the stored envelope without re-encrypting.

## What this does not cover

An unlocked or compromised phone, a compromised mailbox or operator allowed to register a new phone document, and a party who can replace the trusted verifier, its configuration or its replay ledger. If the threat includes arbitrary code execution as the OS user who owns those files, move verification and replay state out of that user's custody. File permissions and in-process crypto do not defend against the owning user.

## Current boundary

The candidate exposes the explicit tool, authoritative admission adapter, append-only proof and one-use socket check only when a desk-supplied authenticated approval provider is present. The default entry point supplies none. Verify the signer, phone pin and replay custody before any enablement. Pair the physical phone, verify the full action at Joel's display settings, and run the live positive and refusal cases. Until then, all T3 turns remain unverified.
