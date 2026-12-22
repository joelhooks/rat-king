# Mailbox pilot

Local proof only. No deployment authority, Cloudflare deployment or real recipient sends. The optional hosted Worker wakes an agent DO after mailbox admission.

`src/worker.ts` projects generated `@rat-king/lexicon` routes. Application Effect services own admission, idempotency, sequenced events, snapshots and leases. The SQL adapter groups authoritative changes in DO SQLite transactions. The XState v6 delivery machine keeps wake results out of delivery state.

One Mailbox DO is named by recipient DID. A separate AuthTokens DO owns service-wide JWT replay rejection across all mailboxes and methods. DID documents in Worker configuration contain only public P-256 JWKs and explicit authentication/keyAgreement membership. The pilot admits configured or operator-registered did:web accounts. Static documents win over registration. Unknown-DID lookups touch the Mailbox DO for that name; that is acceptable for the pilot. Network resolution and key-history verification remain later adapters.

Bindings and build metadata live in `src/bindings.ts`. Bundles require build-supplied version and commit; `/.well-known/rat-king/version` reports those literals. No runtime Git access. No tracked Wrangler configuration.

The generated runtime XRPC methods acquire, renew, release and resolve the exclusive lease in each DID's Mailbox DO. Acquire never steals, even from the same issuer. The server mints a TID lease ID, increments the persistent generation and clamps expiry to five minutes. Renew and release require the current unexpired fence. Only the DID itself may change its lease. Resolve allows the DID or an issuer in `LEASE_RESOLVERS`, an optional JSON array that defaults to `[]`. Legacy lease rows still decode, and expiry or release never resets generation.

For a new admission, a sender with a live lease must supply its exact `leaseId` and `generation` to `mailbox.send`. The check reads the sender's own Mailbox DO. An unfenced send is allowed only without a live lease; a stale or partial fence cannot admit new mail. `mailbox.deliver` requires the recipient's fence and records runtime injection. Repeating delivery returns the original delivery receipt without appending another event. Listing never mutates delivery. Ack requires current, unexpired lease ID/generation and a delivered message; repeated valid acks return their original receipt. TerminalDelivery records sender-authorized expiry or terminal failure without reviving terminal messages. The optional hosted-agent adapter supplies runtime injection. No message-expiry scheduler is supplied: trusted adapters must call those private ports and consume receipt events. Transient wake failures must not call terminal failure.

An authenticated sender retrying the exact same envelope at the same mailbox gets the original admission receipt, even after lease turnover or a key change. The mailbox checks for that receipt before checking the current lease and keys. Different envelope bytes for the same sender and TID return `Conflict`.

Canonical envelope bytes identify a sender-DID/TID admission forever in this proof: records and terminal receipts are not pruned. There are therefore no retention gaps or CursorExpired cases yet. SenderReservation is a typed seam only. A recipient DO cannot reserve the same sender/TID across different recipients; the sender outbox/handoff belongs to later work.

## Read one admission

`GET /xrpc/sh.mschf.ratking.mailbox.getAdmission` takes `senderDid`, `recipientDid` and `messageId`. A fresh service-auth token for this method must identify the exact sender or recipient. The reply contains the stored canonical DAG-CBOR `envelopeBytes` and `admittedAt` from the original accepted receipt. Delivery, ack and retry do not change either field. Delegated copies are not original admissions. An unrelated caller gets `403` without a mailbox lookup; a participant gets `404 AdmissionNotFound` for a missing admission. Reads neither move custody nor require a reader lease.

There is no delivered or acked message TTL. Envelope expiry can change delivery state but does not delete evidence. A future retention change must not treat a missing admission as proof. Until there is an independently verifiable admission archive, an approval consumer must refuse when it cannot read back either admission. It can still report a verified signature and a recorded decision-time admission check as historical diagnostics, not as fresh verification or authorization.

The route adds no database migration or send-path work. Rolling back the Worker bundle removes the route without changing stored mail; consumers that require it must stay disabled or fail closed.

## Push socket

Upgrade `/xrpc/sh.mschf.ratking.mailbox.subscribe` with only `recipientDid`, `leaseId` and `generation` in the query. The first JSON frame is `{ "$type": "sh.mschf.ratking.mailbox.subscribe#auth", "token": "<fresh service-auth JWT>" }`. Its issuer must be the recipient and its `lxm` must be the subscribe NSID. The normal signature, audience, expiry and replay checks apply. Successful authentication emits exactly one notice with the current watermark, atomically with marking the socket authenticated. This first notice is the ready and catch-up barrier: clients wait for it before listing. Every later committed append emits its own notice, so appends racing authentication are either included in the barrier or announced after it. Tokens never belong in URLs or persisted socket attachments.

Hibernatable sockets use `acceptWebSocket`, lifecycle attachments and DO alarms for the five-second authentication deadline. After each committed append, an authenticated holder receives `{ "$type": "sh.mschf.ratking.mailbox.subscribe#notice", "seq": 1 }`, with no sender, TID or content. Catch up through list's exclusive `afterSeq`. A newer generation or release closes the old sockets; expiry closes them at the next notice. Close codes are `4408` for authentication timeout, `4401` for authentication failure and `4409` for a stale lease. Hibernation preserves attachments; owner migration requires reconnecting.

## DID registration

`admin.putDidDocument` allows only issuers in `OPERATOR_DIDS`, an optional JSON array that defaults to `[]`. It stores the public document in the DO named by its ID. Identical repeats return the DID; different documents fail with `DocumentConflict`. Static documents cannot be overridden. They come from the `DID_DOCUMENTS` variable, or from a copy bundled into the Worker when the variable is absent (the hosted Cloudflare declaration, where a text binding is too small). Key rotation is not available in this version.

## Name issuer

One global Issuer DO (`ISSUER`, instance `issuer`, added by migration `v2`) lets enrolled hosts register Pi names without the operator key. It serves three generated methods under `sh.mschf.ratking.identity`:

- `enrollHost`: operator-only (`OPERATOR_DIDS`). Stores the host DID and registers its public document create-only, exactly as `admin.putDidDocument` does, so the host's service-auth JWTs resolve.
- `register`: `{ name, document } → { did }`. The caller must be an enrolled host. The name must match pi-ratking's grammar and must not be in `ISSUER_RESERVED`. The document id must equal the DID derived from `ISSUER_DID_TEMPLATE` (`{agent}` replaced by the name, `/` by `.`). The document must be a bare public-key document: any extra field, private JWK field included, is refused. The first enrolled host to register a name owns it. An identical repeat by that host returns the same DID; any other registration of the name returns `NameTaken`. The issuer writes the document into the DID's Mailbox DO before binding the name, then rechecks the binding in the same transaction that writes it. A Mailbox DO that already holds a different document returns `DocumentConflict` and the name stays free.
- `listNames`: any authenticated caller pages `{ name, did, document }` by name, 100 per page.

Policy is pure (`src/issuer-policy.ts`); storage is DO SQLite (`src/issuer-store.ts`). `ISSUER_DID_TEMPLATE` is required; without it, or with a malformed `ISSUER_RESERVED` JSON array, `register` answers `MailboxUnavailable`. Names registered through `admin.putDidDocument` are not in the issuer's directory. There is no revoke or transfer route.

## Hosted mailbox loop

Use `src/hosted-worker.ts` to compose Mailbox, AuthTokens and Agent in one Worker. Bind `AGENT` to its Agent class, add Agent to the SQLite migration, and set `HOSTED_AGENTS` to a JSON array of hosted DIDs. The mailbox-only entry remains available without agent bindings. The mailbox app imports the agent-runtime port and composition adapter, never pi-durable.

On a new admission, the Worker best-effort calls the hosted recipient's private `wake()` RPC. An exact send retry returns the original receipt without another wake or wake-attempt record. A delegated copy can wake its recipient only when the mailbox first stores the copy, not when it confirms a retry. Separate `wake_attempts` rows record accepted or unavailable; they never change delivery state. An accepted wake means the agent accepted work, not that it answered. A failed attempt write logs a warning without a retry or a change to send success.

Set `RAT_KING_AGENT_WAKE_SINCE` for a hosted build. The Worker receives `AGENT_WAKE_SINCE`, a UTC instant such as `2026-01-01T00:00:00Z`. Missing or invalid values disable drains, including existing alarms. Use a fixed cutoff, not a new timestamp on each deploy. Check pending admissions, unfinished harness work and the model binding before activation. Hosting stays off in mailbox-only deployments.

Also set `RAT_KING_AGENT_DAILY_REQUESTS` to a positive decimal integer and `RAT_KING_AGENT_NOTICE_DESK` to a registered, non-hosted desk **name**, not a DID. Verify the desk has an active lease and an encryption key at activation. A sleeping desk does not block wakes or drains. The agent queues notices and can send to the desk's mailbox even when its reader is offline. A model change requires an idle harness. The agent holds new work when it reaches the request cap for that UTC day. This counts model requests, not dollars. Just before and after UTC midnight, an agent can spend two full caps in 24 hours. The default thread limit is three answers per ten minutes. Override it with `RAT_KING_AGENT_THREAD_ANSWERS` and `RAT_KING_AGENT_THREAD_WINDOW_MS`. A held thread does not block a new root. Both limits queue encrypted desk notices.

The hosted Worker alone exposes two read-only GETs under `/xrpc/`. Use a fresh service token for the exact method, with the mailbox audience. Only an operator DID or the configured notice desk DID can read them. Both require a hosted agent DID as the `did` query parameter. Responses use `Cache-Control: no-store`.

- Run `sh.mschf.ratking.agent.checkActivation` before enabling a hosted reader. Require HTTP 200 with `ready: true`. This checks the activation settings, the live non-hosted desk and its encryption key, and proves the agent's private keys match its registered document with a local signed, encrypted round trip. It does not enable hosting or change the model.
- Poll `sh.mschf.ratking.agent.status` independently of the notice channel. It reports `paused`, `pausedSince` and `nextDrainAt` (Unix milliseconds or null), `consecutiveFailures`, `queuedNotices`, `requestsToday` (UTC) and `oldestDeliveredAgeMs` (null if none). A notice-only alarm is not a drain. Age starts at the oldest outstanding delivered receipt, not admission or redelivery. The two objects are read separately; the result is not an atomic snapshot. No mail content or identifiers are returned.

**Rolling back to release 5:** first disable hosting, drain active model work and use the mailbox-only entry without an `AGENT` binding. Before invoking release 5 tooling, remove `RAT_KING_AGENT_WAKE_SINCE`, `RAT_KING_AGENT_DAILY_REQUESTS`, `RAT_KING_AGENT_NOTICE_DESK`, `RAT_KING_AGENT_THREAD_ANSWERS` and `RAT_KING_AGENT_THREAD_WINDOW_MS` from the stage file. The older parser rejects unknown keys even if their values are empty. Preserve the agent database for recovery. Do not use a rollback to enable hosting.

The agent acquires a mailbox lease through the same authority. A lease conflict counts as a failed drain. On a cold start it reads every page of one list snapshot. A warm agent rechecks the last event of its complete snapshot and folds only the suffix through the new fixed watermark. Incomplete reads discard the cache and authorize no reconciliation. Restart agents after a mailbox restore; one overlapping event does not verify the whole history. Only accepted, queued or delivered messages enter the pending set. A lease change after injection can repeat the message at a new event number. The agent keeps the original admission time and accepts that repeat only when the envelope and current delivered receipt match in full. It renews before injection and acknowledgment. Listing itself still does not deliver anything. The agent opens and verifies envelopes inside the isolate, submits through AgentHarness, delivers its signed reply through the same XRPC authentication and routing handler as the CLI, then acknowledges the original. Each drain handles at most ten eligible messages. Private skips do not use these slots. The agent stores the next eligible drain time in SQLite and schedules remaining work at least 60 seconds after the batch. The limit applies to processing, not to reading the snapshot. The reply's encrypted signed payload contains `replyTo` and `autoReply: true`. A marked reply or a message with an original admission time before the cutoff (or no usable time) stays readable. The agent records a private skip instead of submitting it to the model, answering it or settling it in the mailbox. Reply delivery uses same-Worker DO stubs, never an outbound HTTP call.

Failed drains back off from 65 seconds to one hour. After six consecutive failures the agent pauses, queues one desk notice and holds the mail. Repair the cause and send a new message: the next wake retries after the stored deadline. Success resets the counter. A gateway disconnect, HTTP 429, 500, 502, 503 or 504, a 45-second timeout or an interrupted event stream holds the input and queues one notice for that failure streak. Retries reuse the submission. HTTP 400 and model refusals remain final. Even after an interrupted sixth attempt, the paused agent retries notices hourly without reading mail. The sender fence still applies: an active competing reader can block the notice until its lease ends. Monitor paused agents outside the mailbox too. With no new wakes a failed run can add at most six lease redeliveries per outstanding delivery, then no more.

See [agent-runtime](../../packages/agent-runtime/README.md#hosted-mailbox-loop) for configuration, checkpoints, model egress restrictions and limits. Production has no evidence route.

## Checks

`pnpm check` runs workspace typechecks and the strict stack gates. `pnpm test` runs the retained local suites.

The manual configured-target and celld qualification suites were retired. There is no current runner for those proofs. Cloudflare adapter qualification remains undone.

## Local runtime provenance

celld v0.6.1, arm64 macOS asset: `https://github.com/denoland/celld/releases/download/v0.6.1/celld-aarch64-apple-darwin.gz`

Release SHA-256 (compressed asset): `3033cc4f428433f4239ac616a04092cd4b6c7db19f2f5ba9926c86ec56c34c95`

The generated server's runtime `@atproto/lexicon` dependency bundled and initialized successfully on celld. ES256 service auth uses `crypto.subtle.importKey('jwk')` and `crypto.subtle.verify` with ECDSA P-256/SHA-256 inside celld. A bundle-graph test confirms the test Worker includes the envelope compatibility adapter; HPKE is no longer forbidden in Worker graphs.

The v0.6.1 isolate has two P-256 WebCrypto defects: raw public export returns 91-byte SPKI instead of 65-byte SEC1 (`crates/celld/js/crypto.js:339-344`), and raw ECDH public import is unsupported (`crypto.js:254-327`). The envelope package applies instance-local, guarded serialization/import adapters, including an on-curve check before JWK import. `/test/p256-raw` still reproduces the original 91-byte export. `/test/hpke/open` opens a Node-sealed envelope; `/test/hpke/seal` seals a reply that Node opens and verifies. The retired real-node proof checked both directions. These routes exchange ephemeral proof keys over loopback only and never enter the production Worker. No suite, AAD, signing-byte, wire-version or pin changes. Crypto remains **unreviewed**; see the envelope README for repros, source locations and removal conditions.
