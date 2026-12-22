# Standing mailbox: isolated rehearsal only

`cf-replica` owns stage `replica`, Worker `rat-king-mailbox-replica` and private R2 bucket `rat-king-replica-snapshots`. `standby` and `rehearsal` update that same stack. Neither operation destroys it. The preview stack, its state and its teardown probe are independent. Use one desk writer and one external state directory per account. Do not put state, credentials or cell contents in a checkout. No automatic deployment.

**Do not connect real cells or clients.** The launcher accepts four synthetic identities. Use a new fixture, isolated source, clean target and dedicated bucket for the first drill. Do not reuse a previous drill's cursor or identities on another source. Check account permissions, paid capacity, storage and retention first. Stop on a new charge or a login prompt. The desk alone runs network commands.

## Prepare and prove locally

Use the matching celld source archive and its locked dependency graph. The two examples below adapt its existing epoch-chain and LTX decoder. `BUILD` is a fresh private build directory, `CELL_SOURCE` a clean celld checkout matching the source store. Verify the decoder version before reading a new store format.

```sh
set -euo pipefail
set +x
umask 077
mkdir -m 700 "$BUILD"
git -C "$CELL_SOURCE" archive HEAD | tar -x -C "$BUILD"
mkdir -p "$BUILD/crates/ltx/examples" "$BUILD/bin"
cp tools/cf-replica/{fixture,restore}.rs "$BUILD/crates/ltx/examples/"
cargo build --locked --manifest-path "$BUILD/Cargo.toml" -p celld-ltx --example restore --example fixture --features object_store/fs
export REPLICA_TEST_BIN="$BUILD/target/debug/examples"
ln -s "$REPLICA_TEST_BIN/restore" "$BUILD/bin/replica-restore"
export PATH="$BUILD/bin:$PATH"
pnpm exec vitest run --project cf stacks/cf/ --disableConsoleIntercept --reporter=verbose
```

Require `REPLICA_LOCAL_MS`, `REPLICA_DELTA_MS` and the CF suite green. Without `REPLICA_TEST_BIN` the same test starts from SQLite and does not exercise the Rust adapter. The epoch-chain test then only logs `REPLICA_TEST_BIN unset` and proves nothing. The measured path uses a synthetic AuthTokens database, in-memory object reads and real workerd DO SQLite. It excludes the filer, R2 round trips and cron delay.

Keep the following environment in one private shell without tracing. The command substitution captures freshly generated test keys; do not run its inner command separately or print the environment. For repeat runs the desk should supply the same fixture via its encrypted credential store. Never use real keys.

```sh
export RAT_KING_REPLICA_FIXTURE="$(node --input-type=module -e '
import { Effect } from "effect";
import { makeIdentity } from "./tools/cf-measure/identities.ts";
const id=crypto.randomUUID();
const [hosted,service,...readers]=await Effect.runPromise(Effect.forEach(["host","service","a","b"], n=>makeIdentity("did:web:cfpreview-"+id+"-"+n+".test.invalid")));
process.stdout.write(JSON.stringify({hosted,service,readers}));')"
test -n "$RAT_KING_REPLICA_FIXTURE"
node stacks/cf/rehearse.ts local
```

Expect `PRIMARY_SEND_READ_ACK_PASS`, `REPLICA_SEND_READ_ACK_PASS`, `RETURN_SEND_READ_ACK_PASS`. The local command starts a primary, seeds the two reader mailboxes through a test-only standby adapter and opens the real standby and rehearsal bundles in turn over the same replica storage. It checks the standby 503 before switching. The hosted identity reaches workerd via an environment binding, not the config file. The CF suite also invokes the real scheduled handler twice on a shared fake queue. The adapter is never a deploy entrypoint. Each leg opens two readers, waits for leases, sends one quiet encrypted message, matches its run and message ID, acks it and releases both leases before changing the client origin. Zero sends, errors or a missing ack fail the drill.

## Offline first-create plan

After generating the fixture, run in a subshell with a new, empty, external state directory. Set Alchemy's standard Cloudflare API-token environment input to the literal `offline-only` in the subshell. Do not inject credentials. This uses the stock planner with a simulated empty account. The offline transport returns Cloudflare `NoSuchBucket` only for the named bucket GET on the zero account. Other requests get a local refusal. No network or remote state is consulted.

```sh
(
  export RAT_KING_STATE_DIR="$(mktemp -d "$HOME/.cache/replica-plan.XXXXXXXX")"
  export ALCHEMY_TELEMETRY_DISABLED=1 RAT_KING_CF_OFFLINE_PLAN=true
  export RAT_KING_COMMIT="$(git rev-parse HEAD)" RAT_KING_VERSION=local
  export CLOUDFLARE_ACCOUNT_ID=00000000000000000000000000000000
  node stacks/cf/cli.ts plan standby
  node stacks/cf/cli.ts plan rehearsal
)
```

Check the Worker graph for `crons: ["* * * * *"]` on standby and `crons: []` on rehearsal. Require `OFFLINE_FIXTURE`, two creates, ten Worker binding creates and no stack actions in each independent first-create plan. Alchemy's `providerMode: live` identifies the provider implementation, not network access. These plans do not compare standby to rehearsal, check namespace IDs or prove the account is empty. Inspect the real diff before deployment and again before switching.

## Desk deploy

Use the same Alchemy account and API-token environment injection as [preview](README.md). `RAT_KING_STATE_DIR` must be an absolute, private external directory, retained across updates. Supply the approved release version in `RAT_KING_VERSION`. Run from clean, reviewed source. No gateway or sidecar inputs.

```sh
export ALCHEMY_TELEMETRY_DISABLED=1 RAT_KING_COMMIT="$(git rev-parse HEAD)"
unset RAT_KING_CF_DEPLOY_APPROVED
export RAT_KING_CF_OFFLINE_PLAN=false RAT_KING_CF_PLAN_APPROVED=true
node stacks/cf/cli.ts plan standby
```

Record `REPLICA_PLAN_DIGEST` from the successful live plan. Deployment requires that exact digest, not a fresh read of the latest file. It checks the saved digest and the re-evaluated plan inside the stack before applying that same plan once. Any mismatch or missing receipt requires a new plan and inspection. The digest covers the action summary, resource generation status, graph, target, account, fixture, commit and version, not all provider state. A replacement in progress or a retained old generation blocks deployment even on a no-op: Alchemy can delete old generations during cleanup. Require stage `replica`, just `snapshots` and `mailbox`, only creates on first deploy, no replacement or deletion. Stop if the bucket or Worker is already owned elsewhere. On subsequent plans require only the expected Worker change. Only after inspecting the plan:

```sh
RAT_KING_CF_REVIEWED_PLAN='INSPECTED_DIGEST' RAT_KING_CF_DEPLOY_APPROVED=true node stacks/cf/cli.ts deploy standby
curl -fsS "$REPLICA_ORIGIN/.well-known/rat-king/version"
curl -sS -o /dev/null -w '%{http_code}\n' "$REPLICA_ORIGIN/"
```

Expect `STANDBY_DEPLOYED`, exact commit and version, then `503`. Set `REPLICA_ORIGIN` to the verified `https://rat-king-mailbox-replica.<account-subdomain>.workers.dev` origin, no trailing slash. The minute trigger consumes only pending objects. Verify the Cloudflare schedule separately after each deployment. Rehearsal disables the trigger. There is no public restore route. Check Worker logs for `REPLICA_SYNC` with `applied`, `examined`, `backlog` and `lagMs`. An empty pass proves no freshness. A failed invocation, backlog, poison key, missing source heartbeat or positive `failed` count blocks promotion. The drain pages through pending keys, gives each cell one turn before second turns, and orders each cell by watermark. Lag includes upload age even for keys outside the 300-cut apply budget; examined cuts also include source age. It does not measure undiscovered source events. `REPLICA_SYNC_FAILED` includes the cell, key and reason. Transport failures, resets, missing predecessors and unknown errors retain the original pending key and defer that cell for this pass. Before deleting a successfully processed key the drain conditionally advances `applied/<sha256(binding:name)>` without regressing a newer head. Compare its contents to the same suffix in `heads/`. Stop on missing or unequal applied heads for seeded active cells, even when the queue is empty. A cold-only baseline does not have an applied receipt yet. The drain copies a deterministically invalid object to `poison/<binding>:<name>/<end>/<previous>` before removing it. Failed quarantine leaves the original. Reconcile each chain against its DO head, recover missing predecessors and replay the verified original keys in order before clearing quarantine. Do not treat an empty pending queue as recovery.

## Separate source relay

Install `rclone` and the built `replica-restore` on the relay host. Inject two environment-only rclone remotes `source` (read-only S3, bucket `faux-cells`) and `target` (write access only to the isolated replica bucket plus reads for transfer verification). Disable tracing and persistent logs. The relay uses `--config /dev/null`. Never bind the live store. Use an encrypted private local volume, mode 700, for the persistent SQLite cache and cursor `REPLICA_SCRATCH`. Treat that cache and R2 as sensitive mailbox data. Do not log the stream or include it in a report.

`REPLICA_INVENTORY` points to an external JSON array. Map every source scope from `celld cell list --all --json` to its original name, not its hashed DO ID. Example shape: `[{"scope":"Mailbox:abc","binding":"MAILBOX","name":"did:web:cfpreview-reader.test.invalid"}]`. Use matching fixture DIDs and the service DID for `AUTH_TOKENS`. Exclude `ISSUER` from the isolated source and inventory: its pruned lookup slots can have an AUTOINCREMENT watermark higher than any remaining row. The relay rejects an inventory containing that binding before any transfer. Issuer replication requires sequence preservation first. No speculative mappings. Unmapped creates stop the tail. Provide ordered JSON events with `directory`, `eventNotification` and `tsNs`. `weed` 4.48 prints each event indented over many lines; the relay joins those and also accepts one compact event per line. A cut-off event or any other output, including the `tail <filer>: <err>` line `weed` prints on failure, stops the tail with the cursor unmoved. Start capture before seeding and retain an overlap for restart. One relay writer only.

```sh
export REPLICA_FEED_APPROVED=true
node stacks/cf/feed.ts seed
weed filer.meta.tail -filer="$FILER" -pathPrefix=/buckets/faux-cells/cells/ -timeAgo="$OVERLAP" | node stacks/cf/feed.ts tail
```

Run `tail` as its own supervised process with pipe failure propagation. On reconnect, resume inclusively at or before `REPLICA_SCRATCH/resume-ns` using the metadata subscription or a sufficient `-timeAgo` overlap. Alarm on pipe exit, even exit zero. Expect `REPLICA_PUBLISHED` with bytes and elapsed milliseconds for each changed cut. Check the source cursor against the filer independently. A cursor past feed retention, schema mismatch, oversized cut or divergent row requires investigation and a verified new baseline, not a cursor bump.

Seed lists each supplied scope once, reconstructs its epoch chain and keeps one local SQLite image. Cold mailbox seeds stay under `cold/` until the DO first activates. Other seeds and changes go to `pending/`. Tail fetches level-zero objects that are created, overwritten or renamed into place, and skips any at or below the cached watermark. Deletes, renames away and compactions only advance the cursor. It checks epoch and contiguous txids, applies pages to a private copy and compares tables using SQLite `EXCEPT`. Only changed rows go to R2. No raw SQL, raw pages or celld ownership records enter a DO. Native DO storage cannot mount celld pages. Each DO transaction commits deletes, inserts and the high-water mark together. Older deliveries are ignored; conflicting same-cut content fails. The Worker deletes only processed queue objects. R2 is a transport and cold seed store, not an independent archive of applied tails.

One writer owns the scratch directory. Startup reads the R2 `heads/` mirror and finishes each local outbox before grouping new events. Each transition stages the next SQLite image, atomically renames a journal containing both watermarks and sample time, advances the local pointer, uploads the cut and then its published head, then clears the journal. The prior image remains until publication. Replay uses the same key `pending/<binding>:<name>/<end>/<previous>`, not a window timestamp. A missing cache with a published head fails closed; never blindly replace a cold seed. Recovery covers process interruption, not disk loss. The committed crash test uses filesystem stand-ins for the two external commands. Keep command stderr on a private sink only.

A continued epoch starts at the preceding cut's next transaction (celld `crates/ltx/src/client/epochs.rs`). When an event's object is gone, skips a transaction or starts an epoch the cached image cannot continue, the relay logs `REPLICA_REBUILD`, copies that cell's whole `ltx` tree, decodes it and exports the net row difference from the last published cut. The rebuilt image must reach the event's watermark, or the relay stops with the cursor unmoved. Rebuilding reads the whole cell, so repeated `REPLICA_REBUILD` lines mean the relay is behind or losing events. celld keeps level-zero files for `CELLD_LTX_RETENTION_SECS` (86400 by default) and deletes only whole older epochs below the chain base. It records those in `ltx/retired.json`; the decoder skips retired epochs and refuses an unreadable mark or one above the chain. The celld decoder validates file CRC. For tails with database checksums it also compares the prior and resulting image checksums. Files flagged without database checksums lack that second guarantee. Export rejects unkeyed tables and unrepresented AUTOINCREMENT high-water marks.

Tail groups up to 256 input lines or five seconds, whichever comes first. For each cell it checks every LTX against the preceding local image and exports one net delta from the last published watermark. Even a zero-row delta advances the fence. It checkpoints the last timestamp only after every cell succeeds. Replay an interrupted window inclusively. Each published window costs up to three routine PUTs (cut, recoverable head and applied receipt), plus an applied-head read. A hot cell may save PUTs; a sparse one does not. At 8.208 million input transactions per 30 days and an illustrative gross $4.50 per million writes, unbatched costs $110.81. Two, five or ten transactions per window cost $55.40, $22.16 or $11.08 respectively. Excludes allowances, lists, reads, storage, retries, seed and poison writes, DO usage and the relay. Record transactions per published object rather than assuming a batching ratio.

`REPLICA_IMAGE` records SQLite and input LTX bytes locally, including images too large to export. For a faux sample, pass the fixture encoder a second argument: a closed, checkpointed 4096-byte-page synthetic mailbox SQLite file. Compare the decoded file and LTX bytes with the published JSON bytes. The encoder creates a single baseline, not historical LTX. Local samples using the mailbox tables and message indexes, a recipient and one event per message with 1024 random payload bytes per message:

| Messages | LTX bytes | SQLite bytes | JSON bytes |
| -------- | --------: | -----------: | ---------: |
| 0        |      2464 |        77824 |       1041 |
| 64       |    101455 |       208896 |      99563 |
| 1024     |   1561381 |      2301952 |    1581763 |

Keep oversized cells origin-only. Seed only the small approved inventory, not the whole source. Lazy DO activation does not save the initial R2 seed PUT. An unseeded cell needs a verified baseline before routing.

## Switch and return

Stop the faux source writer, capture its final cursor, drain the relay through it, stop the relay and confirm the last queue drain succeeded. Check the bucket for no pending keys and reconcile counts against the relay. No writer may run on both sides. Do not promote on missing evidence.

```sh
node stacks/cf/cli.ts plan rehearsal
```

Inspect the change to the same Worker. No new namespaces, bucket changes or destructive actions. After approval:

```sh
RAT_KING_CF_REVIEWED_PLAN='INSPECTED_REHEARSAL_DIGEST' RAT_KING_CF_DEPLOY_APPROVED=true node stacks/cf/cli.ts deploy rehearsal
curl -fsS "$REPLICA_ORIGIN/.well-known/rat-king/version"
REPLICA_DRILL_APPROVED=true node stacks/cf/rehearse.ts live
```

Expect `REHEARSAL_DEPLOYED`, the same version readback and the three send/read/ack labels. The primary legs stay on one disposable local server. Only the middle leg uses Cloudflare. The drill does not edit installed clients. The client switch is a fresh client layer with the other `endpoint`, not a DNS change. For an isolated Pi client, pre-stage two private `RATKING_CONFIG` files differing only in `endpoint`; stop the reader, select the absolute alternate config path and restart. To return, stop it, restore the original path and restart. Verify the recipient receipt each way. An installed Pi or phone flip is not covered by the driver.

On failure or completion close rehearsal clients, plan `standby`, inspect, deploy `standby` and repeat the version and 503 checks. Keep the stack and state. Verify the standby version reached every live object. Check each affected object for pending alarms before reseeding and again before tailing. Stop if any alarm remains or any object is unaccounted for. Standby alarm handlers only delete their alarm and log `REPLICA_ALARM_CLEARED`; a log alone does not prove no alarms remain. Never destroy it as drill cleanup. This reverses the endpoint and code, not writes. The replica copies `traffic_outbox` and `name_outbox` as they stood at the last cut, and rehearsal classes run the normal flush, so a row the primary also flushes is flushed twice. Both flushes stay inside the replica: traffic goes to its own service mailbox, where `(recipient, recipient_seq)` is unique and a repeat is ignored, and standing goes to its own issuer object, which is not replicated and starts empty. Neither reaches the primary or a person. The third flush, delegated copies, never runs because this stack does not set `DELEGATION`; its copies would also go to the replica's own mailboxes, where a repeated copy ID is ignored. Standing on the replica is therefore incomplete until issuer replication exists, and a rehearsal cannot prove it. Do not resume a source tail over divergent rehearsal rows. Rehearsal marks each activated cell as diverged, even on a read. Standby refuses deltas and same-or-older seeds on those cells. Only a newer, complete seed clears the marker in the same transaction as the row replacement.

While standby is closed and the relay stopped, use a fresh random UUID per object and pass. Write a private R2 object at `inspect/<uuid>` containing only the JSON binding and name, e.g. `{"binding":"MAILBOX","name":"did:web:cfpreview-example.test.invalid"}`. The scheduled drain takes up to 16 inspections per pass and writes `status/<uuid>` before removing the request. This wakes a cold object. Do not inspect the whole mailbox population. Inspect every affected faux object, including shared service objects. Match the binding, name and fresh sample time. Require `alarm: null`, `diverged: false` and a non-null SQL watermark matching the source head for replicated cells. An old applied receipt alone cannot authorize a switch. Missing, stale, unknown, fenced or unaccounted objects block resumption. On return, a fenced object requires reconciliation even if its source watermark did not move. Fresh inspections after reseeding need new UUIDs. Never reuse a request key. Account for an extra R2 LIST per minute and the inspection RPC, reads and writes. For the first isolated probe only, include `"challenge":true` to check the R2 binding. A successful receipt then also requires a create-only PUT, refusal of a duplicate, an ETag-matched replacement and refusal of a stale ETag on a temporary challenge key. A missing response or a leftover challenge key requires investigation.

For a disposable drill only, keep the relay stopped and verify no pending cuts. Reconcile all rehearsal writes or explicitly approve discarding them. Advance each affected faux source past its published watermark and fence it again. With the same scratch and an inventory restricted to those cells, run `REPLICA_DISCARD_APPROVED=true node stacks/cf/feed.ts reseed`. Never persist the discard flag in the relay environment. It requires the prior published baseline, journals a full replacement under `pending/` (including MAILBOX), and leaves the original cold object alone. After confirming the same discard approval still applies, recover interruptions with `REPLICA_DISCARD_APPROVED=true node stacks/cf/feed.ts seed` to finish outstanding journals, then reseed any omitted cells separately. Do not restart tail until all new applied receipts match, pending is empty, any quarantined failures are investigated, and every activated cell is accounted for. An excluded or missing source, such as ISSUER, requires separate isolation or reconciliation; reseeding the mailbox does not repair it. Preview `teardown-probe` is only for a separately destroyed preview; its pagination fix in `6ad1339` expects `WORKER_ABSENT_PASS` and `NAMESPACES_ABSENT_PASS`.

## Limits before real traffic

This is not production failover. No reverse replication, automatic promotion, distributed writer fence, automatic discovery, KV/alarm transfer or resumable large-image chunking. Exact table shapes, scalar text/safe integers/null and cuts up to 4,000,000 bytes only. Preflight sizes and stop on unsupported schemas. The relay copies a local image and scans changed cells' tables for each transaction; benchmark hot cells before sizing it. The consumer handles at most 300 cuts per minute, serially, before provider limits. Measure throughput, lag, R2 object sizes and DO row writes under representative load. Account for cold activations and source cache space. No health claim from local timings alone.
