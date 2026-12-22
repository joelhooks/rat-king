# Durable agent proof

A pi-durable Harness answers inside a celld v0.6.1 Durable Object using the object's own SQLite. Killing the isolate node during a committed tool run and restarting on the same data directory settles the original submission. The local crash-recovery proof was retired; this is not a deployed agent service.

## Port and adapter

`src/port.ts` owns Effect Schema contracts and the `AgentHarness` service: `submit({ requestId, content })` returns a branded submission ID, `wait(id)` returns `Done { id, answer }` or `Unanswered { id, reason }`, and `resume(requestId)` continues checkpointed work only when there is no unrelated unfinished submission. The scheduler resumes all work together. A root conversation’s interrupted background compaction may continue without an unfinished input. A model switch still needs an idle harness. Operations fail with `HarnessFailure`. The public port imports no pi-durable, chord or pi-ai types.

Before restarting, the hosted loop requires a complete snapshot through one fixed mailbox watermark. The warm reader verifies the previous final event and reads every new page. A cold reader starts at zero. A gap, unknown state, inconsistent page or read failure logs an error and stops the drain without cancelling or resuming work. Only a root input absent from that complete pending set and matched to a pending or submitted journal checkpoint can be withdrawn. For a placed input the adapter requires an exclusive run. It marks the generation aborted and omits that input from future model context before starting the scheduler to settle the abort. Other unfinished requests still block resume.

`piDurableLayer(storage, options, model)` implements that port. Its scoped Layer owns one Harness and closes it on scope exit. Provider setup stays in the adapter's caller. Without model bindings the test installs faux; with model bindings it installs model gateway. One Harness owns each storage.

`durableSqlite(host)` adapts synchronous DO SQL to pi-durable's asynchronous facade. A Promise tail orders all outside operations, transactions and close. Transaction callbacks receive a separate executor that expires when the callback settles. Other work cannot enter that transaction. The host transaction owns commit and rollback; close drains the queue without closing the DO's host-owned SQLite connection. Bigints must fit JavaScript's safe integer range; byte arrays become DO SQL blob bindings.

Sources: [pi-durable's facade contract](https://github.com/earendil-works/pi/blob/b2b5c42f6138b73ec4b2f49ec0ca468800f88586/packages/durable/src/storage/sqlite/database.ts), [celld v0.6.1 async transactions](https://github.com/denoland/celld/blob/v0.6.1/crates/celld/js/harness.js#L1898-L2011), and the existing `apps/mailbox/src/worker.ts` SQL binding. celld's async transaction holds the input gate, wraps a SQLite savepoint and permits the callback's root SQL handle to use that transaction. The facade adds its own queue because the upstream contract also excludes concurrent work from the same event.

## Checks

`pnpm test` runs the retained local suites. The SQLite facade tests check rollback, queue ordering, expired handles and close.

The celld crash-recovery suite and its test Worker were retired. No current runner reproduces that proof.

## Model access

`src/model-access.ts` provides `ModelAccess` through an Effect Layer. `Config` reads `MODEL_GATEWAY_BASE_URL`, `MODEL_GATEWAY_CREDENTIAL` as `Redacted`, and `MODEL_GATEWAY_MODEL` (default `gpt-6-sol`). The exact allowlist is `gpt-6-sol`, `gpt-6-luna`, `claude-opus-5-5`, `claude-haiku-5-5` and `gpt-6.3-astra`. A different ID fails with `ModelRefused` before provider construction or any fetch. The refusal unit test checks both `claude-sonnet-5` and `claude-fable-5-1`.

The adapter connects to an OpenAI- and Anthropic-compatible model gateway. The provider exposes only the validated selection, with static Bearer auth and no environment lookup, discovery, aliases or model fallback. Use the proxy's IDs verbatim: `gpt-6-sol`, not Pi's native-provider name `gpt-6.1-sol`. Sol/Luna use pi-ai's OpenAI completions API. The other three IDs use the loopback sidecar. It runs Claude Code for Opus and Haiku and uses Responses SSE for Astra. Imports use the models and lazy API subpaths only. The 32,768-token context and 1,024-token output ceilings are local POC limits, not measured provider limits. Cost rates are unknown and represented as zero; recorded token usage is not a billing receipt.

Sol and Luna receive the model-gateway base URL as a plain binding and the key as a secret binding. Each sidecar model uses `CLAUDE_SIDECAR_BASE_URL` (explicit loopback HTTP port and `/v1` path) and `CLAUDE_SIDECAR_CREDENTIAL`; missing sidecar config fails closed. The default remains `gpt-6-sol`. See [the sidecar proof](../../apps/claude-sidecar/README.md). Invented example values only:

```json
{
  "MODEL_GATEWAY_BASE_URL": "https://models.example.invalid/v1",
  "MODEL_GATEWAY_CREDENTIAL": "example-key",
  "MODEL_GATEWAY_MODEL": "gpt-6-sol"
}
```

### Historical model qualification

The celld model-access suite was retired. Results below record past local runs, not current qualification. The sidecar's earlier local proof is recorded in its [README](../../apps/claude-sidecar/README.md#local-proof-receipt).

Observed sol result: **316 input + 12 output = 328 tokens**, settled `Done`. The initial run reached `Done` but its evidence assertion failed because pi-durable stores indexed document kinds as JSON strings. The corrected query reads `record.kind`; a second sol turn passed. No successful sol proof was repeated after that.

The retired Opus probe made one native messages request with thinking off, no tools, no beta headers, no identity cloaking and no retries. It recorded the observed outcome, not a success assertion.

**Opus not proven.** The first request returned `404 status code (no body)` because the SDK received an OpenAI `/v1` base and requested `/v1/v1/messages`. After fixing the route and obtaining approval for one corrected attempt, the gateway returned HTTP 400 at **2026-10-05T05:27:49Z**:

```json
{
  "type": "error",
  "error": {
    "type": "invalid_request_error",
    "message": "\"thinking.type.disabled\" is not supported for this model. Use \"thinking.type.adaptive\" and \"output_config.effort\" to control thinking behavior."
  }
}
```

No further calls were made. This is not evidence of the anticipated extra-usage refusal or of successful Opus generation. A future adaptive-thinking probe needs separate approval. Luna, model-key revocation, rate limits, provider failure recovery, real-model crash recovery and paid usage remain untested.

The historical minified browser Worker bundle was **1,221,199 bytes**: **+221,713 bytes** over the sol-only adapter (999,486 bytes), and **+569,220 bytes** over the S3 faux-only bundle. The shared fixture includes both provider SDKs; no additional dependency or lockfile change was needed.

## Hosted mailbox loop

`src/mailbox-loop.ts` owns AgentMailbox, AgentJournal and AgentKeys contracts and the Effect drain. `src/hosted.ts` adapts one hosted agent DID to one DO and one pi-durable Harness. The mailbox composition Worker supplies local authenticated XRPC and static DID resolution. No provider implementation enters the loop contract.

The XState lifecycle checkpoints pending → submitted → answered → sealed → replied → acked. An unanswered submission checkpoints unanswered → failed and records a terminal mailbox receipt with the public-safe detail `Agent harness settled unanswered`; its exact reason stays in the private agent journal. Each submission uses `requestId = senderDid/messageId`. The journal stores the submission ID and the exact sealed reply before sending. A retry reuses that ciphertext and sender/TID, rather than resealing a conflicting admission. The journal and Pi Durable use the same DO SQLite store. Pi Durable opens it with `openDurableObjectSqliteStorage(ctx.storage)`. A wake schedules an alarm no earlier than the agent's SQLite deadline. The alarm arms recovery before draining and clears it only after success with no intervening wake or remaining work. Each batch handles at most ten eligible messages. Private skips and held threads do not consume those slots. The next batch waits at least 60 seconds after completion. An early wake or restart cannot reset the deadline. Alarms serialize and each drain owns a scoped harness. It resumes unfinished inputs and submitted checkpoints before revisiting holds or starting new work. A running background summary gets up to ten seconds to finish before the harness closes. A slower summary can still spend another request on restart. The agent reserves its retry before starting work. Failures back off from 65 seconds by a factor of three up to one hour. The sixth consecutive failure pauses automatic drains. Mail stays pending. The next wake authorizes a retry after the stored deadline. A successful drain clears the counter. Completed drains and safe operation-only failures remain available through private evidence RPC.

An operator can drop a submitted input after a failed drain. The agent serializes the operation with drains and looks up the exact sender DID and message ID. It checks a complete pending snapshot under a normal lease before writing the failed receipt, then records the submission ID on the failed checkpoint. After the next wake, reconciliation can withdraw only that matching input when the mailbox no longer lists it. It never resumes the dropped generation. See the [operator procedure](../../apps/mailbox/README.md#hosted-mailbox-loop).

The registry is empty: **no tools, no CodingTools, no tool-bearing extensions, no shell, filesystem or network tools**. Model input is text; settlement returns text. The agent adds no listener. In gateway mode its only outbound transport is the model gateway's configured origin. `src/model-egress.ts` passes an origin-checked fetch into both provider stream methods, rejects other origins with EgressRefused, and disables automatic redirects. Connection failures, HTTP 401, 403, 404, 408, 429 and every 5xx hold the question. So do successful responses without an event stream and error frames inside a stream, even after partial text or alongside a completion marker. Explicit invalid-request, context-length and refusal errors remain final. The adapter allows 45 seconds to receive headers, then 45 seconds between nonempty chunks, up to five minutes total. During processing the reader renews its ordinary one-minute lease every 30 seconds. A failed renewal interrupts the drain. The adapter buffers each gateway event stream up to 4 MiB before giving it to Pi. A read error, missing terminal frame or overflow interrupts the drain rather than committing a partial answer. The agent retries the same durable submission on the drain backoff and queues one notice for the failure streak. Each attempt spends another request and may repeat inference. A structured `model_not_found` error holds the submission even when it arrives as HTTP 400 or an invalid-request frame. Other HTTP 400 errors and model refusals remain final. The guarded provider exposes static chat models only, without discovery, refresh, deferred, image or classification network paths. Replies stay within the Worker through Mailbox stubs.

Worker configuration selects the same code path:

- `AGENT_MODEL=gateway`: requires `MODEL_GATEWAY_BASE_URL` and the secret `MODEL_GATEWAY_CREDENTIAL`; `MODEL_GATEWAY_MODEL` defaults to `gpt-6-sol`. The existing exact allowlist still applies. The proof uses low thinking and disables provider retries. The drain owns retries and counts each request.
- `AGENT_MODEL=faux`: installs pi-ai's faux provider with the scripted one-line answer `Faux agent answer.` on every turn. Both gateway URL and credential bindings must be absent, not empty. No proxy origin or network-capable provider is installed. This is the mode available to a later faux deployment; it does not authorize one.
- `AGENT_WAKE_SINCE`: required for drains. Set `RAT_KING_AGENT_WAKE_SINCE` in the hosted stack to a fixed UTC timestamp ending in `Z`, with whole seconds or three fractional digits. A missing or invalid value disables wakes and drains. Only a question without a journal checkpoint is subject to the cutoff. Once work starts, the agent continues it even if the cutoff moves. The agent compares the original admission timestamp, not the sender's clock or a delivery update. For new work, missing, invalid or earlier admissions end in the private journal as `skipped` with reason `before-activation`. The agent signs `autoReply: true` inside its own encrypted replies. A verified message with this marker ends as `skipped` with reason `auto-reply`; a `replyTo` reference alone remains eligible. Skips are terminal for the agent but do not settle or remove mail. At the end of the drain the adapter reports skipped references under the ordinary reader lease so the mailbox can exclude them from its age alarm. A failed report leaves them visible to the alarm until another drain repeats the checkpoint evidence.
- `AGENT_DAILY_REQUESTS`: required positive integer per agent per UTC day. SQLite reserves each gateway fetch or faux request before invocation, including retries and compaction. A crash can spend a slot even if the request never reaches the model. This is not a token or dollar cap. The last permitted request can finish. If another is needed, the harness closes without settling that input as failed. Remaining work resumes no earlier than the next UTC day. This is not a rolling limit. With a correct clock, requests just before and after UTC midnight can spend two full caps in 24 hours. Each distinct clock day gets its own allowance.
- `AGENT_THREAD_ANSWERS` and `AGENT_THREAD_WINDOW_MS`: positive integer overrides, default 3 and 600000. The window cannot exceed one day. A verified `replyTo` links a question to its parent by sender and message ID. The agent reserves a slot before submission and refreshes it at reply admission. A restart reuses the reservation. A new root has its own window. A full thread stays pending until the oldest slot expires. The first hold starts a notice episode. Rolling the window does not send another notice. The thread must clear its holds on a complete drain and have no recent answers in the window before new traffic can start another episode.
- `AGENT_NOTICE_DESK`: required non-hosted desk name. The adapter resolves an issuer binding or a configured static document under the issuer template. Only the activation check requires a live desk lease and a published desk encryption key. A wake with valid settings arms the alarm even while the desk is offline. On activation and before processing mail, the agent signs and seals a local random challenge using its private signing key and published agreement key. It opens and verifies the result using its private agreement key and published signing key. A mismatch stops processing before any message can be failed. The proof never sends mail. Model changes still require an idle harness. The agent queues signed encrypted notices for quota, thread and failure incidents. It stores each sealed notice before sending and retries the same bytes for that destination. A desk change to a different DID re-seals queued notices under new message IDs. Both desks may see a notice if the first receipt was lost. A paused agent retries pending notices hourly without acquiring a lease or reading mail. An indefinitely renewed competing lease can block all sends. Monitor paused agents independently. All of these Worker settings use a `RAT_KING_` prefix in stage files. See the [release 5 rollback procedure](../../apps/mailbox/README.md#hosted-mailbox-loop).
- `HOSTED_AGENTS`: JSON array of agent DIDs only. No host inventory or addresses.
- `AGENT_IDENTITIES_CREDENTIAL`: secret JSON array of `{ did, signing, agreement }` with private P-256 JWKs. It never enters tracked config or Alchemy state. The local proof generates it in a mode-600 OS-temp `.dev.vars`. celld v0.6.1 strips outer quotes but does not JSON-unescape them, so this binding contains raw one-line JSON, not a double-encoded JSON string.

The hosted adapter wraps ModelAccess without changing `src/model-access.ts`. The runtime pins pi-ai on both sides of the Harness boundary. A newer transitive copy has incompatible private stream and transcript types.

### Hosted recovery proof

In a disposable `celld dev`, bundle `apps/mailbox/src/hosted-worker.ts` with `hostedBindings`. Generate fresh sender, host and desk identities. Enroll the host and register the desk by name with the scratch issuer. Send one signed encrypted request with a synthetic challenge. Interpose a loopback gateway that holds the first request before forwarding. Kill only the dev process with SIGKILL while that request is open. Restart with the same project and storage. Do not resend or wake. Check the journal through a test-only wrapper, never a public route.

The restarted object had one `submitted` entry. Its alarm retried through the model gateway (HTTP 200). The sender verified one answer with the original `replyTo` and expected challenge, the journal showed `acked` with the same submission ID, and the mailbox recorded the acknowledgment. This proves one interrupted turn, not cross-deployment delivery or recovery before a wake is accepted.

Repeat with the bridge forwarding the first request and consuming the entire HTTP 200 stream through `[DONE]`, but withholding all bytes from the Worker. Kill celld at that point. On restart the alarm reused the same journal submission, and the sender verified one correlated encrypted answer and an acknowledged request. **The model gateway completed two requests for that one submission.** The journal cannot recover a response it never received. Budget for repeated inference and possible duplicate billing. Do not infer exactly-once tool effects from one mailbox answer.

### Recovery gate: at-least-once inference, exactly-once effects

Require one delivered reply and one committed write per logical operation, not one execution attempt. A replayable tool needs a durable idempotency key scoped by principal, conversation, submission and stable operation slot. Bind a digest of the arguments to that key. Reuse the recorded result on retry and reject a conflicting payload. The destination must commit the write and its receipt atomically or provide equivalent idempotency. A local journal alone cannot protect an external send. If a destination cannot reconcile an ambiguous result, do not mark that tool replay-safe.

In scratch only, install one replay-safe `mark` tool on an otherwise empty registry. Use a deterministic model stream that requests the write and answers only after the tool returns its receipt. Use one principal, one submission and one fixed marker slot. Have an independent SQLite sink insert a marker unique on `(submission, slot)`. After it commits, kill celld without returning the tool response. Restart, withhold no further tool responses and let the alarm recover. Require two attempts on the same key, one row and a confirmed tool result. Then kill celld after `mailbox.send` succeeds but before the `replied` checkpoint. Restart from `sealed`. Require byte-identical reply replay, one verified answer in the sender mailbox and one acknowledged submission. Fail the gate on a new submission, a second write or a second answer. This fixture does not authorize tools or establish these properties for arbitrary providers.

### Historical real-loop proof

The celld mailbox-loop suite was retired. The receipt below records an earlier local run, not a current qualification command.

Observed local result: the final real sol run, after merging the sidecar landing, passed in **9.65 seconds**. Two real sol turns ran in total: the initial proof and the owner-requested post-merge proof. No third attempt ran. The CLI alias in this pasted output is anonymized.

```text
S5 mailbox loop: mode=gpt-6-sol low; endpoint/key [REDACTED]
send --from [client]: {"receipt":{"message":{"messageId":"3mx4bqoug5ktr","senderDid":"did:web:sender.example.invalid"},"recipientDid":"did:web:agent.example.invalid","seq":1,"state":"accepted"}}
open --as [client]: {"body":"2 + 2 = 4.","replyTo":{"messageId":"3mx4bqoug5ktr","senderDid":"did:web:sender.example.invalid"},"senderDid":"did:web:agent.example.invalid","tid":"3mx4bqozq3222","verified":true}
original=acked; duplicate receipt=original; reply count=1; submission count=1; wake receipts=2 accepted; tools/extensions=0
```

The retired faux variant also passed locally without gateway calls. Retained local tests check same-origin dispatch, foreign-origin/port and userinfo refusals, and redirect suppression.

Not tested in the historical run: deployment or Cloudflare; multiple hosted agents or questions; the door-3 secret-file shortcut as a production key-delivery mechanism; real-key custody, rotation or DID resolution; crash at reply/ack boundaries; failed/unanswered receipt behavior end to end; gateway failures, revocation or rate limits; lease contention or takeover; pagination under concurrent admissions; expiry, pruning, sustained load, alarms or missed-wake recovery. Admission-to-wake remains best-effort. The recovery guard starts only when the alarm runs. Crypto remains unreviewed. No deployment, release or publication capability changed.

## S3 memory baseline

Measured with celld v0.6.1 on arm64 macOS, using `ps -o rss` against the actual isolate-node PID, not the dev supervisor. A live-clock sampler probes every 25 ms during both runs; short spikes can fall between samples. Values are whole-process RSS, not an isolated V8 heap measurement.

| Measurement                            | KiB RSS |
| -------------------------------------- | ------: |
| Idle node, before loading the agent DO |  60,048 |
| After loading the agent DO             |  72,288 |
| Sampled peak across both runs          |  81,248 |
| Restarted node, after settlement       |  77,552 |

Minified test Worker bundle: **651,979 bytes**. Loading the DO added 12,240 KiB in this run. Temp artifacts include `before.json`, `after.json` and `measurement.json`.

## Upstream and limits

Experimental upstream API, pinned exactly: `@earendil-works/pi-durable`, `@earendil-works/chord` and `@earendil-works/pi-ai` are all **1.1.0** in this package. Each installed package manifest declares **MIT**. Installation needed no release-age exclusions. The stale 0.86.1 exclusions remain untouched.

Not tested: Cloudflare, deployment, multiple production DOs, sustained load, cancellation, unsafe tools, schema upgrades, all SQLite conformance cases, rollback failure, or crash at every instruction boundary. A crash during an uncommitted faux stream may reissue the model request; faux deferred handles are process-local. This proof covers recovery after a committed tool-call response, not durable provider-side streaming or exactly-once external model requests.
