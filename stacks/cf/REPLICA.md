# Standing mailbox: isolated rehearsal only

`cf-replica` owns stage `replica`, Worker `rat-king-mailbox-replica` and private R2 bucket `rat-king-replica-snapshots`. `standby` and `rehearsal` update that same stack. Neither operation destroys it. The preview stack, its state and its teardown probe are independent. Use one desk writer and one external state directory per account. Do not put state, credentials or cell contents in a checkout. No automatic deployment.

**Do not connect real cells or clients.** The launcher accepts four synthetic identities. Use a new fixture, isolated source, clean target and dedicated bucket for the first drill. Do not reuse a previous drill's cursor or identities on another source. Check account permissions, paid capacity, storage and retention first. Stop on a new charge or a login prompt. The desk alone runs network commands. The live drill has its own runbook, [DRILL.md](../../tools/cf-replica/drill/DRILL.md).

## Prepare and prove locally

Use the matching celld source archive and its locked dependency graph. The examples below adapt its existing epoch-chain and LTX decoder; `cell` writes fixtures through celld's own `Db::sync`. `BUILD` is a fresh private build directory, `CELL_SOURCE` a clean celld checkout matching the source store. Verify the decoder version before reading a new store format.

```sh
set -euo pipefail
set +x
umask 077
mkdir -m 700 "$BUILD"
git -C "$CELL_SOURCE" archive HEAD | tar -x -C "$BUILD"
mkdir -p "$BUILD/crates/ltx/examples" "$BUILD/bin"
cp tools/cf-replica/{cell,fixture,restore}.rs tools/cf-replica/drill/relay_cell.rs "$BUILD/crates/ltx/examples/"
cargo build --locked --manifest-path "$BUILD/Cargo.toml" -p celld-ltx --example cell --example restore --example fixture --example relay_cell --features object_store/fs
export REPLICA_TEST_BIN="$BUILD/target/debug/examples"
ln -s "$REPLICA_TEST_BIN/restore" "$BUILD/bin/replica-restore"
export PATH="$BUILD/bin:$PATH"
pnpm exec vitest run --project cf stacks/cf/ --disableConsoleIntercept --reporter=verbose
```

Require `REPLICA_LOCAL_MS`, `REPLICA_DELTA_MS` and the CF suite green. Without `REPLICA_TEST_BIN` the same test starts from SQLite and does not exercise the Rust adapter. The tests in `chain.test.ts` and the relay rehearsal in `drill.test.ts` are then reported as skipped. A run with skips there has not tested the Rust decoder. The measured path uses a synthetic AuthTokens database, in-memory object reads and real workerd DO SQLite. It excludes the filer, R2 round trips and cron delay.

Keep the following environment in one private shell without tracing. The command substitution captures freshly generated test keys; do not run its inner command separately or print the environment. For repeat runs the desk should supply the same fixture via its encrypted credential store. Never use real keys.

```sh
export RAT_KING_REPLICA_FIXTURE="$(node tools/cf-replica/drill/cli.ts fixture)"
test -n "$RAT_KING_REPLICA_FIXTURE"
node stacks/cf/rehearse.ts local
```

Expect `PRIMARY_SEND_READ_ACK_PASS` twice, then `ISSUER_LOOKUP_PASS`, `STANDING_REPAIR_PASS`, `REPLICA_SEND_READ_ACK_PASS` and `RETURN_SEND_READ_ACK_PASS`. The local command starts a primary and copies the issuer after the first leg and the reader mailboxes after the second, so the two copies disagree. It seeds them through a test-only standby adapter and opens the real standby and rehearsal bundles in turn over the same replica storage. `STANDING_REPAIR_PASS` prints the `repaired` count; the command fails if that is 0. No message is sent to the replica until the repair has finished. It checks the standby 503 before switching. The hosted identity reaches workerd via an environment binding, not the config file. The CF suite also invokes the real scheduled handler twice on a shared fake queue. The adapter is never a deploy entrypoint. Each leg opens two readers, waits for leases, sends one quiet encrypted message, matches its run and message ID, acks it and releases both leases before changing the client origin. Zero sends, errors or a missing ack fail the drill.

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

Check the Worker graph for `crons: ["* * * * *"]` on standby and `crons: []` on rehearsal. Require `OFFLINE_FIXTURE`, two creates, fifteen Worker binding creates and no stack actions in each independent first-create plan. Alchemy's `providerMode: live` identifies the provider implementation, not network access. These plans do not compare standby to rehearsal, check namespace IDs or prove the account is empty. Release 15 added five of the fifteen: `AGENT_DAILY_REQUESTS`, `AGENT_NOTICE_DESK`, `AGENT_THREAD_ANSWERS`, `AGENT_THREAD_WINDOW_MS` and `AGENT_WAKE_SINCE`. The first real update of a standby deployed before it adds those five. Leave their `RAT_KING_AGENT_*` inputs unset. Inspect the real diff before deployment and again before switching.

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

Expect `STANDBY_DEPLOYED`, exact commit and version, then `503`. Set `REPLICA_ORIGIN` to the verified `https://rat-king-mailbox-replica.<account-subdomain>.workers.dev` origin, no trailing slash. The minute trigger consumes only pending objects. Verify the Cloudflare schedule separately after each deployment. Rehearsal disables the trigger. There is no public restore route. Check Worker logs for `REPLICA_SYNC` with `applied`, `examined`, `backlog` and `lagMs`. An empty pass proves no freshness. A failed invocation, backlog, poison key, missing source heartbeat or positive `failed` count blocks promotion. The drain pages through pending keys, gives each cell one turn before second turns, and orders each cell by watermark. Lag includes upload age even for keys outside the 300-cut apply budget; examined cuts also include source age. It does not measure undiscovered source events. `REPLICA_SYNC_FAILED` includes the cell, key and reason. With the reason `Pass failed` it means the whole pass stopped and the invocation failed. Inspections still run after a failed pass. Transport failures, resets, missing predecessors and unknown errors retain the original pending key and defer that cell for this pass. Before deleting a successfully processed key the drain conditionally advances `applied/<sha256(binding:name)>` without regressing a newer head. Compare its contents to the same suffix in `heads/`. Stop on missing or unequal applied heads for seeded active cells, even when the queue is empty. A [cold-only mailbox](#cold-only-mailboxes) has no applied receipt yet. The drain copies a deterministically invalid object to `poison/<binding>:<name>/<end>/<previous>` before removing it. Failed quarantine leaves the original. Reconcile each chain against its DO head, recover missing predecessors and replay the verified original keys in order before clearing quarantine. Do not treat an empty pending queue as recovery.

### Contract

A standby can only apply the tables it was built with. An older Worker treats a cut with an unknown table as damaged and moves it to `poison/`. So every scheduled pass writes the Worker's binding and table list, its row format and the time as the R2 object `contract`, before it drains. The relay compares that object with its own at startup, before each window that changes a cell and once a minute. It stops with `Standby contract unavailable`, `Standby contract differs from this relay` or `Standby contract is stale`, publishes nothing and leaves the cursor where it was. A contract is stale when its time is more than five minutes from the relay's clock in either direction. So a standby whose schedule stops for five minutes stops the relay too: fix the schedule, then let the supervisor restart the relay. During a long seed, reseed or retry it also compares again before publishing a cell, whenever the last comparison is more than a minute old. An idle relay compares once a minute, so it stops on a stale contract too.

Each pass also records its result in `contract`: when it last finished, how many cuts failed, how many were queued, the lag, and whether `poison/` holds anything. The relay reads that result from outside Cloudflare and logs `REPLICA_STANDBY_FAULT` when any of these is true:

- no pass has finished for five minutes, or none ever has
- a cut failed in the last pass
- `poison/` is not empty
- more than 300 cuts were queued, which is more than one pass can apply
- the oldest queued cut was more than five minutes old

It logs once for each change in that list and `REPLICA_STANDBY_RECOVERED` when it empties. It keeps publishing throughout. **Alarm on `REPLICA_STANDBY_FAULT` at the relay host.** That one line covers a failed sync and a growing backlog, and needs no access to Worker logs. A large seed raises it until the queue drains, and the first pass after a new deployment can too. If the relay itself is down nothing watches the standby, so alarm on the relay's exit as well.

This costs two writes and one list a minute, about 130,000 Class A operations a month or $0.58 at $4.50 per million, plus a read from the pass and one from the relay, about $0.03 at $0.36 per million.

Deploy the standby first, let one scheduled pass run, then start the relay from the same commit. Before a deployment that changes the table list, stop the relay and let `pending/` empty. The contract does not cover a column added to a known table: that cut is refused as `Snapshot schema mismatch`. **Stop the relay before any Worker rollback as well.** A Worker from before contracts leaves the last one behind, and the relay goes on trusting it for up to five minutes. A Worker from before the time was added publishes a contract this relay reads as different. `drill/cli.ts closed` checks the deployed commit as well as the contract.

### Cold-only mailboxes

A mailbox whose only copy so far is its seed under `cold/` has no `applied/` receipt, even after it is inspected. It holds no rows until something wakes it. It then loads that seed, and the seed must fit the tables of the Worker that is running then. A release that changes the `MAILBOX` tables therefore leaves every unopened seed too old.

**Before deploying such a release, load the seeds while they still fit.** List the names under `cold/` whose `applied/<sha256(MAILBOX:name)>` does not exist. On the release that is running, inspect each one, at most 16 per pass, and require its watermark to equal its `heads/` entry. A loaded mailbox keeps its rows across the deployment.

A seed that is already too old logs `REPLICA_COLD_FAILED` with the name and reason, and its inspection answers `COLD_RESTORE_FAILED`. The standby leaves the object empty instead of blocking it, so a full copy repairs it: advance the source past its published watermark, then `reseed` that cell. A quiet mailbox has nothing to advance it, and once the primary is gone nothing can. Then deploy the release the seed was made for, inspect the mailbox there, and deploy the newer one again. A rehearsal never opens a mailbox whose seed does not load.

The drain applies a cell's newest full copy before its other cuts. Older cuts are then ignored and removed, and later ones follow in order. So a `reseed` works however many refused cuts are queued behind it. A damaged full copy goes to `poison/` and the older chain applies on the next pass.

## Separate source relay

Install `rclone` and the built `replica-restore` on the relay host. Inject two environment-only rclone remotes `source` (read-only S3, bucket `faux-cells`) and `target` (write access only to the isolated replica bucket plus reads for transfer verification). Disable tracing and persistent logs. The relay uses `--config /dev/null`. Never bind the live store. Use an encrypted private local volume, mode 700, for the persistent SQLite cache and cursor `REPLICA_SCRATCH`. Treat that cache and R2 as sensitive mailbox data. Do not log the stream or include it in a report.

`REPLICA_INVENTORY` points to an external JSON array. Map every source scope from `celld cell list --all --json` to its original name, not its hashed DO ID. Example shape: `[{"scope":"Mailbox:abc","binding":"MAILBOX","name":"did:web:cfpreview-reader.test.invalid"}]`. Use matching fixture DIDs. `AUTH_TOKENS` has two scopes: the service DID and `<service DID>#by-expiry`. A token cell published before `tokens_by_expiry` existed needs a `reseed`. Include the issuer as binding `ISSUER`, name `issuer`; see [The issuer](#the-issuer). An inventory without it still replicates mailboxes, but the promoted replica cannot open its issuer. No speculative mappings. A scope missing from the inventory is held (see [Held cells](#held-cells)) while the others continue. Provide ordered JSON events with `directory`, `eventNotification` and `tsNs`. `weed` 4.48 prints each event indented over many lines; the relay joins those and also accepts one compact event per line. A cut-off event or any other output, including the `tail <filer>: <err>` line `weed` prints on failure, stops the tail with the cursor unmoved and logs `REPLICA_FEED_REFUSED` with the reason. Start capture before seeding and retain an overlap for restart. One relay writer only.

```sh
export REPLICA_FEED_APPROVED=true
node stacks/cf/feed.ts seed
weed filer.meta.tail -filer="$FILER" -pathPrefix=/buckets/faux-cells/cells/ -timeAgo="$OVERLAP" | node stacks/cf/feed.ts tail
```

Run `tail` as its own supervised process with pipe failure propagation. On reconnect, resume inclusively at or before `REPLICA_SCRATCH/resume-ns` using the metadata subscription or a sufficient `-timeAgo` overlap. Alarm on pipe exit, even exit zero. Expect `REPLICA_PUBLISHED` with bytes and elapsed milliseconds for each changed cut. Check the source cursor against the filer independently. A cursor past feed retention, schema mismatch, oversized cut or divergent row requires investigation and a verified new baseline, not a cursor bump.

Seed lists each supplied scope once, reconstructs its epoch chain and keeps one local SQLite image. Cold mailbox seeds stay under `cold/` until the DO first activates. Other seeds and changes go to `pending/`. Tail fetches level-zero objects that are created, overwritten or renamed into place, and ignores higher levels. An object created at or below the cached watermark is a replay and is skipped. One that overwrites an existing object at or below it makes the relay read the whole cell again and compare it with the last published image. A difference holds the cell. A level-zero object that is deleted or renamed away gets the same whole read, because the object that replaces it would look like a replay. The exception is celld's own cleanup: it names the oldest epoch it keeps in `ltx/retired.json` before it deletes older ones, so a deletion below that mark only advances the cursor. A missing or unreadable mark means a whole read. A published cell whose whole chain is deleted at the source is held as `Source copy failed`. Compactions only advance the cursor. It checks epoch and contiguous txids, applies pages to a private copy and compares tables using SQLite `EXCEPT`. Only changed rows go to R2. Each row carries its source `rowid`, so the replica returns rows in the order the source does when a query leaves the order open. A source `VACUUM` that renumbers rows is published as ordinary row changes. No raw SQL, raw pages or celld ownership records enter a DO. Native DO storage cannot mount celld pages. Each DO transaction commits deletes, inserts and the high-water mark together. Older deliveries are ignored; conflicting same-cut content fails. The Worker deletes only processed queue objects. R2 is a transport and cold seed store, not an independent archive of applied tails.

One writer owns the scratch directory. Startup reads the R2 `heads/` mirror and finishes each local outbox before grouping new events. Each transition stages the next SQLite image, atomically renames a journal containing both watermarks and sample time, advances the local pointer, uploads the cut and then its published head, then clears the journal. The prior image remains until publication. Replay uses the same key `pending/<binding>:<name>/<end>/<previous>`, not a window timestamp. A missing cache with a published head holds the cell; never blindly replace a cold seed. Recovery covers process interruption, not disk loss. A cut is exported before its image is staged, so a refused export leaves no journal behind. The committed crash test uses filesystem stand-ins for the two external commands. Keep command stderr on a private sink only.

A continued epoch starts at the preceding cut's next transaction (celld `crates/ltx/src/client/epochs.rs`). The cached image may hold a commit the old owner made after the new epoch's starting point, and celld's level-zero files carry no database checksum that would show it. So the relay never adds a new epoch to an image from an older one, and `restore` refuses to: it copies that cell's whole `ltx` tree, decodes it and exports the net row difference from the last published cut. That logs `REPLICA_EPOCH`; expect one per ownership change. The same rebuild logs `REPLICA_REBUILD` when an event's object is gone or skips a transaction. Rebuilding reads the whole cell, so repeated `REPLICA_REBUILD` lines mean the relay is behind or losing events. The rebuilt image must reach the event's watermark, or the cell is held. celld keeps level-zero files for `CELLD_LTX_RETENTION_SECS` (86400 by default) and deletes only whole older epochs below the chain base. It records those in `ltx/retired.json`; the decoder skips retired epochs and refuses an unreadable mark or one above the chain. The celld decoder validates file CRC. For tails with database checksums it also compares the prior and resulting image checksums. Files flagged without database checksums lack that second guarantee. Export leaves out celld's own `_litestream_seq` and `_litestream_lock` and refuses any other unlisted table, any unkeyed table, and any table whose AUTOINCREMENT sequence is above its highest row. Without that last check a promoted replica would hand out an old ID again. It applies to every table, including `agent_episodes`, whose rows are deleted in normal use: if the highest one goes, that Agent cell is held until the next episode is inserted. A repeated message that `traffic` ignores uses up a sequence number too, so its cell is held until the next new row.

A cell created by an older source release may lack a table this release expects. It is held until the source next opens it and creates the table. A table added to a release has no counterpart in the last published image, so a cell already published needs a reseed from the new release, not a retry.

### The issuer

The issuer holds names, enrolled hosts, roles, standing and retirements. It differs from the other cells in four ways.

**Four tables stay behind.** `peer_lookup_windows`, `peer_lookup_receipts`, `peer_lookup_slots` and `scan_reads` hold short-lived lookup evidence and read budgets. Pruned lookup slots also leave a sequence above the highest remaining row, which the export refuses. The source must still have the four tables. The relay does not read them, and a full copy empties them in the standby. A lookup open at the switch has to be armed again; a reservation made before it is refused. Read budgets start again from zero. The contract lists the omitted tables, so deploy the standby and the relay from the same commit.

**A large full copy travels in parts.** When the issuer's full copy is over 4,000,000 bytes, the relay uploads up to four parts of at most that size at `parts/ISSUER:issuer/<watermark>/<sha256>`, then the manifest under `pending/`. The Worker reads and checks every part before it touches the object, then replaces all rows in one transaction. Until then the object keeps what it had, and a new one stays closed. A manifest with a part missing stays queued and counts as failed on each pass. A changed part sends the manifest to `poison/` and leaves its parts in `parts/`. The Worker removes the manifest first and its parts second, so a crash between the two leaves parts that nothing reads. Remove them by hand once that watermark is in `applied/`. A copy that needs more than four parts, a single row over the limit, or a change over the limit is held as `Oversize snapshot`. No other cell travels in parts. Only a local Worker has applied a copy this large; Cloudflare's own limits on that transaction and its memory are untested.

**It will not open empty.** A rehearsal issuer that never received a full copy refuses every call with `Issuer is not seeded`, so name lookups and registrations answer 503. An empty issuer would let anyone register a name that is already taken. Mail does not prove the issuer is there: a seeded mailbox still sends to a recipient in the configured documents, and the registration check for other recipients lets mail through when the directory does not answer. Use a name lookup to check it.

**It and the mailboxes are copied at different moments.** After the switch, a mailbox can know of a retirement the issuer has not seen, or the reverse, and a retirement can be half finished in `pending_ops`. The rehearsal issuer repairs this itself: it finishes the pending operations, then compares standing with each named mailbox, up to 64 a pass, and both sides take the newer state. A pass starts about a second after the last one ended. It logs `REHEARSAL_STANDING` with the number `remaining` and the number `repaired`, which counts each name once if its pending operation was finished or its issuer record changed, and `REHEARSAL_STANDING_RETRY_PENDING` with a reason when a whole pass failed and will run again. A name that cannot be finished does not hold up the others: every tenth failed try logs `REHEARSAL_STANDING_STUCK` with its DID and the last error from its mailbox. `Standing ticket is still pending` means no error has been seen yet. If the number remaining stops falling, those lines say which mailboxes to look at. A mailbox that does not answer within 10 seconds counts as a failed try, so a pass with many silent mailboxes can take a minute or more, and the log line comes only when the pass ends. The repair stops logging once it has reported 0 remaining. **If there has never been a `REHEARSAL_STANDING` line, the repair has not run:** send the issuer a lookup, and if several minutes still bring no line, check that the rehearsal version is the one deployed and that you are reading its logs. Silence never means finished. The issuer wakes on its first request or on a schedule, and rehearsal has no schedule. **Send it one lookup after the switch, and do not move clients until the number remaining is 0.**

The repair has limits:

- A name registered after the issuer's last copy is lost, and someone else could register it.
- A mailbox that was never replicated is created empty when the repair reaches it.
- A mailbox that cannot open keeps the number above 0. Find it before moving clients.
- A leftover retirement record goes once its mailbox answers. When the holder of a retired name takes its lease again, the mailbox clears the retirement and reports it, and the issuer drops the record in `retired` if it is no newer than that report. The repair compares standing the same way, so it drops leftovers copied from a primary that ran before this rule. Until the repair reaches a name, that name can be missing from the active list. A record with no standing row stays, because no mailbox has reported on it; resolving the name asks the mailbox and settles it.
- **A write accepted before the number reaches 0 can be lost.** If the issuer holds newer standing than a mailbox, the repair replaces what the mailbox has, including a retirement or release the mailbox has just accepted. The client was told it worked and gets no error later. Keep every client off the replica until the number is 0.

### Held cells

A fault in one cell holds that cell. The others keep publishing and the cursor keeps moving. The relay writes `REPLICA_SCRATCH/held/<sha256(scope)>`, a JSON file with the scope, reason and newest watermark seen, before it moves the cursor, and logs `REPLICA_HELD` with the scope and reason. Later events for a held cell only raise that watermark. The replica keeps serving the cell's last published cut, so a held cell is stale, not wrong.

The relay retries a held cell by rebuilding it from its whole chain, at startup and then after one minute, doubling to at most an hour. Retries run beside the tail, so a slow rebuild does not delay the other cells. Changes that arrive during a rebuild are applied before the hold is lifted. The rebuilt image must reach the recorded watermark. Success publishes the difference, removes the file and logs `REPLICA_RELEASED`. `seed` and `tail` finish the other cells and then exit nonzero with `Cells are held` while any remain. **Do not promote while `held/` contains a file.** The one exception is [a primary that is gone for good](#if-the-primary-is-gone-for-good). Alarm on `REPLICA_HELD`.

| Reason | What to do |
| --- | --- |
| `Source copy failed`, `Cell decode failed`, `Invalid SQLite`, `Rebuilt image is behind its event` | Check the cell's `ltx` tree and the source store. The retry clears it once the chain is whole. |
| `Source is behind its published head` | The source lost or rolled back transactions the replica already has. Reconcile it before anything else. |
| `Source rewrote its published head` | The source replaced a transaction the replica already has. Find out which copy is right. The hold clears once the source commits again; otherwise advance the fenced source and `reseed`. |
| `Unrecognised source object` | Something under the cell's `ltx/` has a name celld would not write. Find what wrote it. If it is a file inside an epoch folder, the retry ignores it and rebuilds the cell. If it is a folder beside the epoch folders, such as `e01`, the decoder refuses the whole cell and the reason becomes `Cell decode failed`. The cell then stays held until the owner of the source store removes that folder. |
| `Unmapped cell`, `Missing seed` | Add the scope to the inventory if it is missing, then restart the relay. The retry seeds it. |
| `Unexpected tables`, `Unkeyed replica table`, `Unrepresented sequence high water`, `Oversize snapshot`, `Invalid cell export` | Fix the source schema or row. Until then the cell stays stale. If the cell has an `outbox`, its staged image is damaged instead: follow the steps below. |
| `Unreconciled published head`, `Divergent outbox`, `Unreadable outbox`, `Unreadable published head` | The cache and R2 disagree. The running relay does not retry these, and later events for the cell leave the reason as it is. Follow the steps below. |

To repair a cell whose cache and R2 disagree, stop the relay and copy its scratch directory aside. The cache directory is the SHA-256 of the binding, name and scope joined by colons:

```sh
printf '%s' 'MAILBOX:did:web:cfpreview-reader.test.invalid:Mailbox:abc' | sha256sum
```

The order of keys or entries in the inventory file does not matter. The cache's `head` must equal the cell's object under `heads/` in R2, and the image named by `head` must exist. An `outbox` names the cut being published. If that cut's object is in `pending/`, or its watermark is in `applied/`, finish it by hand: set both heads to the outbox watermark and remove `outbox`. If it is in neither, set `head` back to the outbox's `previous`, check that image is present, and remove `outbox` and the staged image. With no `outbox`, trust whichever head has its cut in `pending/` or `applied/`. Restart the relay: startup checks the cell again and the retry publishes what it missed. If the image itself is lost, create an empty file with the head's name, then run the fenced `reseed` below for that cell alone. It replaces every row and never reads the old image.

To drop a scope that was deleted at the source or is meant to stay out, stop the relay, take it out of the inventory, remove its file from `held/` and restart. A new event for that scope holds it again. An unreadable file in `held/` stops the relay.

Some faults still stop every cell with the cursor unmoved, because every cell shares them: a contract that is missing or differs, a failed upload to R2, a missing `rclone` or `replica-restore`, a scratch disk error, output that is not a metadata event, and an unfinished `reseed` without discard approval. `reseed` stops at the first fault. Every stop logs `REPLICA_FEED_REFUSED` with a reason that contains no path, credential or cell content.

A broken source store or a full scratch disk first looks like a fault in one cell. So before the relay holds a cell over a failed copy or decode, it lists the source bucket and writes and syncs 1 MiB to the scratch disk. If the listing fails it stops with `Source store unavailable`; if the write fails it stops with the file error. A scratch disk with a little more than 1 MiB free still passes that check and the cell is held.

Tail groups up to 256 input lines or five seconds, whichever comes first. For each cell it checks every LTX against the preceding local image and exports one net delta from the last published watermark. Even a zero-row delta advances the fence. It checkpoints the last timestamp only after every cell is published or held. Replay an interrupted window inclusively. Each published window costs up to three routine PUTs (cut, recoverable head and applied receipt), plus an applied-head read. A hot cell may save PUTs; a sparse one does not. At 8.208 million input transactions per 30 days and an illustrative gross $4.50 per million writes, unbatched costs $110.81. Two, five or ten transactions per window cost $55.40, $22.16 or $11.08 respectively. Excludes allowances, lists, reads, storage, retries, seed and poison writes, DO usage and the relay. Record transactions per published object rather than assuming a batching ratio.

`REPLICA_IMAGE` records SQLite and input LTX bytes locally, including images too large to export. For a faux sample, pass the fixture encoder a second argument: a closed, checkpointed 4096-byte-page synthetic mailbox SQLite file. Compare the decoded file and LTX bytes with the published JSON bytes. The encoder creates a single baseline, not historical LTX. Local samples using the mailbox tables and message indexes, a recipient and one event per message with 1024 random payload bytes per message:

| Messages | LTX bytes | SQLite bytes | JSON bytes |
| -------- | --------: | -----------: | ---------: |
| 0        |      2464 |        77824 |       1041 |
| 64       |    101455 |       208896 |      99563 |
| 1024     |   1561381 |      2301952 |    1581763 |

Keep oversized cells origin-only. Seed only the small approved inventory, not the whole source. Lazy DO activation does not save the initial R2 seed PUT. An unseeded cell needs a verified baseline before routing.

## Switch and return

Stop the faux source writer, capture its final cursor, drain the relay through it, stop the relay and confirm the last queue drain succeeded. Require an empty `REPLICA_SCRATCH/held`. Check the bucket for no pending keys and reconcile counts against the relay. No writer may run on both sides. Require `ISSUER` in the inventory with equal `heads/` and `applied/` entries: without it the rehearsal issuer refuses every call and the live drill below fails. Do not promote on missing evidence.

```sh
node stacks/cf/cli.ts plan rehearsal
```

Inspect the change to the same Worker. No new namespaces, bucket changes or destructive actions. After approval:

```sh
RAT_KING_CF_REVIEWED_PLAN='INSPECTED_REHEARSAL_DIGEST' RAT_KING_CF_DEPLOY_APPROVED=true node stacks/cf/cli.ts deploy rehearsal
curl -fsS "$REPLICA_ORIGIN/.well-known/rat-king/version"
REPLICA_DRILL_APPROVED=true node stacks/cf/rehearse.ts wake
```

Expect `REHEARSAL_DEPLOYED`, the same version readback and `ISSUER_LOOKUP_PASS`. That one lookup wakes the issuer. Read the Worker logs until `REHEARSAL_STANDING` reports 0 remaining, and only then run the legs:

```sh
REPLICA_DRILL_APPROVED=true REPLICA_REPAIR_FINISHED=true node stacks/cf/rehearse.ts live
```

Expect the three send/read/ack labels. `REPLICA_REPAIR_FINISHED` records that you read 0 in the logs; the command cannot check it and refuses to start without it. `STANDING_REPAIR_PASS` is printed only by the local command, which can read the databases. The primary legs stay on one disposable local server. Only the middle leg uses Cloudflare. The drill does not edit installed clients. The client switch is a fresh client layer with the other `endpoint`, not a DNS change. For an isolated Pi client, pre-stage two private `RATKING_CONFIG` files differing only in `endpoint`; stop the reader, select the absolute alternate config path and restart. To return, stop it, restore the original path and restart. Verify the recipient receipt each way. An installed Pi or phone flip is not covered by the driver.

On failure or completion close rehearsal clients, plan `standby`, inspect, deploy `standby` and repeat the version and 503 checks. Keep the stack and state. Verify the standby version reached every live object. Check each affected object for pending alarms before reseeding and again before tailing. Stop if any alarm remains or any object is unaccounted for. A hosted agent's mailbox can leave rehearsal with an alarm up to `RAT_KING_AGENT_UNSETTLED_MS` away, 15 minutes by default, so inspect it again after that. Standby alarm handlers only delete their alarm and log `REPLICA_ALARM_CLEARED`; a log alone does not prove no alarms remain. Never destroy it as drill cleanup. This reverses the endpoint and code, not writes. The replica copies `traffic_outbox` and `name_outbox` as they stood at the last cut, and rehearsal classes run the normal flush, so a row the primary also flushes is flushed twice. Both flushes stay inside the replica: traffic goes to its own service mailbox, where `(recipient, recipient_seq)` is unique and a repeat is ignored, and standing goes to its own issuer object. Neither reaches the primary or a person. The third flush, delegated copies, never runs because this stack does not set `DELEGATION`; its copies would also go to the replica's own mailboxes, where a repeated copy ID is ignored. The issuer and the mailboxes are copied at different moments, so standing agrees only after [the issuer's repair](#the-issuer) finishes. Do not resume a source tail over divergent rehearsal rows. Rehearsal marks each activated cell as diverged, even on a read. Standby refuses deltas and same-or-older seeds on those cells. Only a newer, complete seed clears the marker in the same transaction as the row replacement.

While standby is closed and the relay stopped, use a fresh random UUID per object and pass. Write a private R2 object at `inspect/<uuid>` containing only the JSON binding and name, e.g. `{"binding":"MAILBOX","name":"did:web:cfpreview-example.test.invalid"}`. The scheduled drain takes up to 16 inspections per pass and writes `status/<uuid>` before removing the request. If one inspection fails, its answer is `{"failed": reason, "sampled": time}` and the others still run. An answer that cannot be written logs `REPLICA_INSPECTION_UNANSWERED` and stays queued for the next pass. This wakes a cold object. Do not inspect the whole mailbox population. Inspect every affected faux object, including shared service objects. Match the binding, name and fresh sample time. Require `alarm: null`, `diverged: false` and a non-null SQL watermark matching the source head for replicated cells. An old applied receipt alone cannot authorize a switch. Missing, stale, unknown, fenced or unaccounted objects block resumption. On return, a fenced object requires reconciliation even if its source watermark did not move. Fresh inspections after reseeding need new UUIDs. Never reuse a request key. Account for an extra R2 LIST per minute and the inspection RPC, reads and writes. For the first isolated probe only, include `"challenge":true` to check the R2 binding. A successful receipt then also requires a create-only PUT, refusal of a duplicate, an ETag-matched replacement and refusal of a stale ETag on a temporary challenge key. A missing response or a leftover challenge key requires investigation.

For a disposable drill only, keep the relay stopped and verify no pending cuts. Reconcile all rehearsal writes or explicitly approve discarding them. Advance each affected faux source past its published watermark and fence it again. With the same scratch and an inventory restricted to those cells, run `REPLICA_DISCARD_APPROVED=true node stacks/cf/feed.ts reseed`. Never persist the discard flag in the relay environment. It requires the prior published baseline, journals a full replacement under `pending/` (including MAILBOX), and leaves the original cold object alone. After confirming the same discard approval still applies, recover interruptions with `REPLICA_DISCARD_APPROVED=true node stacks/cf/feed.ts seed` to finish outstanding journals, then reseed any omitted cells separately. Do not restart tail until all new applied receipts match, pending is empty, any quarantined failures are investigated, and every activated cell is accounted for. An excluded or missing source requires separate isolation or reconciliation; reseeding the mailbox does not repair it. Preview `teardown-probe` is only for a separately destroyed preview; after the pagination fix in `6ad1339` its read-only live run printed `WORKER_ABSENT_PASS` and `NAMESPACES_ABSENT_PASS`.

## If the primary is gone for good

Nobody has practised this. It says what the replica can give back and what it cannot.

1. **Prove the primary is dead, then fence it.** Unreachable is not dead. Stop every source writer and revoke its write access to the source store, so it cannot come back and commit. If both sides accept writes, each mailbox forks and nothing here can merge the two.
2. **If the source bucket survives, read it one last time.** Stop the relay and run `node stacks/cf/feed.ts seed` with the same scratch directory and inventory. It reads each cell's whole chain and publishes whatever the replica lacks.
3. **If the source bucket is gone too,** run the same `seed` once anyway. It finishes any cut already staged on the relay's disk, then stops with `Source store unavailable`. Nothing newer than that can be recovered from here.
4. **Let the queue drain.** Require an empty `pending/` and `poison/`. Then inspect every cell in the inventory, at most 16 per pass. For each, require `alarm: null`, `diverged: false` and a watermark equal to its `heads/` entry. Require an equal `applied/` entry too, except for a [cold-only mailbox](#cold-only-mailboxes), which has none. This inspection loads every remaining cold seed, so one that no longer fits shows up here as `COLD_RESTORE_FAILED` and not after the switch.
5. **Decide on each held cell by name.** A held cell is whole but old. For each file in `held/`, write down the scope, its reason, the watermark it should have reached and the one it has. The switch opens every cell at once, so promote only if whoever owns each held cell's data accepts losing that difference.
6. **Check the issuer by name.** Require `ISSUER` in the inventory, a watermark equal to its `heads/` entry, and no file for it in `held/`. Unlike a held mailbox, an issuer that was never copied stops the promotion: nothing resolves without it. The nightly archive is the fallback. It holds the issuer's own SQLite file at `celld/Issuer:<id>/ltx/e<N>/db.sqlite` with its `-wal`; take the highest epoch. That file opens without celld, SeaweedFS or any other cell, and `export.ts` can turn it into a full copy once its log is checkpointed. The archive is one compressed stream with `celld/` last, so finding the file means reading all of it. It can be a day old. This was checked with a synthetic file only, and no command here does it end to end.
7. **Promote** as in [Switch and return](#switch-and-return). Its check for an empty `held/` is replaced by step 5. Send the issuer one lookup and wait for `REHEARSAL_STANDING` to report 0 remaining before moving clients. For each name in a `REHEARSAL_STANDING_STUCK` line, use the reason to find out what its mailbox did wrong; the count stays above 0 until the name is finished. With 64 or more silent mailboxes the first `REHEARSAL_STANDING_STUCK` line takes about 13 minutes: a pass asks 64 names, 8 at a time, and waits 10 seconds for each, so it takes about 80 seconds, and a name is called stuck after ten passes. `REHEARSAL_STANDING` still logs after every pass, so use that to tell slow from stopped. That path has only been tested with synthetic cells.

What is lost, whatever happens in steps 1 to 6:

- Commits celld had accepted but not yet uploaded to the source bucket.
- Without the source bucket, also every change the relay had not published. For a held cell that is everything after its last published cut.
- **Issuer changes after its last copy:** names, hosts and roles added since then. A lost name can be registered again by someone else, so compare the issuer's watermark time with the outage before reopening enrolment. Standing and retirements are recovered from the mailboxes where a mailbox has the newer state.
- Open peer lookups and read budgets.
- A hosted agent's overdue-mail history (`hosted_age`, `hosted_skips`). The primary creates those two tables only in a hosted agent's mailbox. The copy leaves them out, and the standby neither keeps them nor watches for overdue mail. They start empty after promotion. The agent marks its skipped mail again on its next pass; until then that mail can raise one false overdue warning.
- KV documents, Durable Object alarms and live leases. The static documents bundled into the Worker are still there. Readers must take new leases.
- Any scope that was missing from the inventory.

Afterwards the replica is the only copy. Take a backup of it before anything else. There is no replication from it to a rebuilt primary, so keep the old one fenced: starting it again, or pointing the relay back at it, would put old rows beside new ones. Going back needs a new verified baseline copied from the replica, and no tool here does that.

## Limits before real traffic

This is not production failover. No reverse replication, automatic promotion, distributed writer fence, automatic discovery, KV/alarm transfer or resumable large-image chunking. Exact table shapes, scalar text/safe integers/null and cuts up to 4,000,000 bytes only. Preflight sizes and stop on unsupported schemas. The relay copies a local image and scans changed cells' tables for each transaction; benchmark hot cells before sizing it. The consumer handles at most 300 cuts per minute, serially, before provider limits. Measure throughput, lag, R2 object sizes and DO row writes under representative load. Account for cold activations and source cache space. No health claim from local timings alone.
