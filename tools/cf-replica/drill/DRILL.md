# Live replica drill

This proves the standing replica in a real account with synthetic cells only. It sends no mail, touches no serving cell and never opens the standby to clients. [REPLICA.md](../../../stacks/cf/REPLICA.md) explains the design, the held-cell reasons and the repairs.

Two people work in turn. The **account operator** holds the Cloudflare credentials and runs `standby.sh` and `cli.ts`. The **source operator** runs `relay.py` and `relay-raw.sh` on the host beside the filer. Each step names its owner. Run steps one at a time and stop at the first line that is not the one listed.

## Stop rules

- `STANDBY_STOP`, `RELAY_STOP`, `RAW_STOP` or a nonzero exit ends the drill. Keep the scratch directory, the source and the R2 objects as they are.
- Do not rerun `start`, `seed` or `delta`. Do not write a head, a cursor or a status object by hand, and do not delete one. Repeat only the checks: `closed`, `cron`, `check`, `status`, `probe-status`, `verify-seed` and `verify-delta`.
- If `held/` in the relay cache contains a file, read its reason and use the table in REPLICA.md.
- One relay and one source writer. Stop any other before starting.
- No shell tracing. Inject credentials through the environment and never put them in an argument, a file or a log.

## Before the first live step

Both operators use a clean checkout of **the same commit**. The Worker is deployed from it before the relay starts. A Worker from an older release does not know every table this relay sends and would quarantine the cuts. Each scheduled pass writes the Worker's table list and the time as the R2 object `contract`. The relay reads it and publishes nothing unless it matches its own and is less than five minutes old. `closed` checks the same thing. The relay also logs `REPLICA_STANDBY_FAULT` when the standby stops finishing its passes, fails or quarantines a cut, or falls behind. The probe in section 1 quarantines a cut on purpose, so expect that line if the relay is running before `clean`.

Rehearse offline, with the examples built as in REPLICA.md plus `relay_cell`:

```sh
cp tools/cf-replica/{cell,fixture,restore}.rs tools/cf-replica/drill/relay_cell.rs "$BUILD/crates/ltx/examples/"
cargo build --locked --manifest-path "$BUILD/Cargo.toml" -p celld-ltx --example cell --example restore --example fixture --example relay_cell --features object_store/fs
export REPLICA_TEST_BIN="$BUILD/target/debug/examples"
pnpm exec vitest run --project cf stacks/cf/drill.test.ts
```

The test runs the drill's own code against the real standby Worker in local workerd, then changes one fact at a time and requires the matching refusal. It also runs `rehearse.py`, which drives `relay.py` and `relay-raw.sh` with real celld LTX files, the real relay and stand-ins for `weed`, `rclone` and the applied receipt. Neither is live evidence.

The source host needs:

- Node 24, Python 3.11 or newer, `weed`, `rclone`, and `relay_cell` and `replica-restore` (the built `restore`) on `PATH`. Check that `rclone` is the real one, not the rehearsal's stand-in.
- A separate, empty source bucket `faux-cells`, never an alias or prefix of a serving bucket.
- `REPLICA_FILER` set to the filer's `host:port`, and a clock synchronised to within a second.
- Two environment-only rclone remotes. `RCLONE_CONFIG_SOURCE_*` reaches only `faux-cells`. `RCLONE_CONFIG_TARGET_*` reaches only `rat-king-replica-snapshots`. Each needs `TYPE=s3`, `PROVIDER`, `ENDPOINT`, `REGION`, `ACCESS_KEY_ID` and `SECRET_ACCESS_KEY`, with list, read and write, and no delete. Never reuse the deploy credential.
- A scratch path `S` that is absolute, does not exist yet and sits on a private disk outside the checkout.

The account operator exports `CLOUDFLARE_ACCOUNT_ID` and Alchemy's standard Cloudflare API-token environment input through approved injection, and `EXPECT_COMMIT` as the full deployed commit. In the steps below `drill` stands for `node tools/cf-replica/drill/cli.ts`.

## 1. Deploy the paired Worker (account)

1. `bash tools/cf-replica/drill/standby.sh plan` prints the live plan, `REPLICA_PLAN_DIGEST` and `STANDBY_PLAN <commit>`. It keeps its state and encrypted fixture in a private directory outside the checkout and refuses a dirty checkout, a second writer or a missing fixture.
2. Inspect the plan. Require stage `replica`, only the existing `snapshots` and `mailbox`, and no creation, replacement, deletion, or change to a namespace, the bucket, the fixture or a route. On a standby last deployed before release 15, expect five added plain-text bindings: `AGENT_DAILY_REQUESTS`, `AGENT_NOTICE_DESK`, `AGENT_THREAD_ANSWERS`, `AGENT_THREAD_WINDOW_MS` and `AGENT_WAKE_SINCE`. Record the five namespace IDs.
3. `bash tools/cf-replica/drill/standby.sh deploy <commit> <digest>` applies that plan and prints `STANDBY_DEPLOYED`. Compare the namespace IDs with the recorded ones.
4. Wait for one scheduled pass, then `drill closed` prints `STANDBY_CLOSED_PASS` and `CONTRACT_PAIRED_PASS`. Before that pass it says `No standby contract yet`, or reports that the contract differs or is stale if an older Worker left one behind.
5. At least 16 minutes after the deploy, `drill cron` prints `CRON_PASS`. It requires each of the minutes from 4 to 15 ago to have run without a failure and listed R2, so run any earlier it would credit the old Worker.

If an earlier probe cell is still there, use it to prove that storage survived the deploy. Run `REPLICA_PROBE_APPROVED=true drill inspect AUTH_TOKENS did:web:cfpreview-probe-<uuid>.test.invalid`, wait for a pass, then `drill probe-status <original tag> <new tag>`. Expect `PROBE_FENCE_ALARM_PASS`.

## 2. Probe the Worker without a relay (account)

1. `drill plan` prints `PROBE_TAG <tag>`. It is local only and expires after 15 minutes.
2. `REPLICA_PROBE_APPROVED=true drill start <tag>` prints `PROBE_QUEUED`. It queues a seed, a delta, a third cut that is wrong on purpose, and an inspection.
3. After a pass, `drill check <tag>` prints `HEAD_FENCE_ALARM_PASS`, `R2_CONDITIONS_PASS` and `QUARANTINE_PASS`. The third cut must be the only object in quarantine, byte for byte. If it says the inspection ran before the cuts, stop and look; the evidence is still there.
4. `REPLICA_PROBE_APPROVED=true drill clean <tag>` checks again, removes only that quarantined cut and prints `PROBE_QUARANTINE_REMOVED`. The cell and its receipts stay.

## 3. Seed through the relay

1. Source: `python3 -I tools/cf-replica/drill/relay.py plan "$S"` prints `RELAY_PLAN <id> <scope> <name>`. All three are synthetic. Send the id and name to the account operator.
2. Source: `REPLICA_FEED_APPROVED=true python3 -I tools/cf-replica/drill/relay.py seed "$S" <id>`, once. Expect `FILER_CREATE_PASS`, then `RELAY_PUBLISHED_PASS` with `event_to_readback_ms`.
3. Source, after a scheduled pass: the same command with `verify-seed`. Expect `SOURCE_APPLIED_PASS` and save `lag_ms`. While the cut is still queued it stops with `not empty: pending`; wait and verify again.
4. Account: `REPLICA_PROBE_APPROVED=true drill inspect AUTH_TOKENS <name>` prints `INSPECTION_QUEUED <tag>`. After a pass and within ten minutes, `drill status <tag> AUTH_TOKENS <name> seed` prints `CELL_FRESH_PASS 0000000000000001:0000000000000001`. The object's own watermark, `heads/` and `applied/` all agree. A mailbox that has only its cold seed has no `applied/` entry, so for that one the other two must agree.

## 4. Follow one change

1. Source, only after step 3.4 passes: `REPLICA_SEED_FRESH=<id>` and `REPLICA_FEED_APPROVED=true` with `relay.py delta "$S" <id>`, once. It writes one transaction and hands its filer event to `feed.ts tail`. Expect `FILER_CREATE_PASS` and `RELAY_PUBLISHED_PASS`.
2. Source, after a pass: `verify-delta`. Expect `SOURCE_APPLIED_PASS` and save `lag_ms`.
3. Account: inspect again and use the **new** tag with `drill status <tag> AUTH_TOKENS <name> delta`.
4. Source: `REPLICA_FEED_APPROVED=true bash tools/cf-replica/drill/relay-raw.sh "$S"` pipes the filer's own multi-line output into the relay for 20 seconds (`TAIL_SECONDS`). Expect `RAW_PIPE_PASS`. `OVERLAP` (`6h`) must reach back past the seed. The relay must publish nothing and hold nothing. Then repeat `verify-delta`.

## 5. Prove a redeploy keeps the cells (account)

Repeat section 1 from the same commit or a later reviewed one. With no new source write, repeat `verify-delta`, then inspect and `drill status ... delta` with a new tag. The watermark must not have moved.

If a later commit changes the table list, stop the relay and let the queue drain before deploying it. The relay from the old commit refuses the new contract. If the change touches the mailbox tables, first load every cold-only mailbox as REPLICA.md describes. Stop the relay before a rollback too: a Worker from before contracts leaves the last one behind, and the relay goes on trusting it for up to five minutes. `closed` catches that rollback at once by its commit.

## 6. Cost (account)

Use a token that can read analytics, once the window has ended and its numbers have settled. `REPLICA_AUTH_NAMESPACE=<id> drill cost 2 10 <probe tag>` prices the ten minutes from the moment the tag was made, over the two accepted cuts. It prints `WINDOW`, `METERS` and `GROSS_MICRO_USD ... PER_CUT ...`. `Missing meters` means no evidence, not no cost.

The figure covers everything in that window: idle schedule passes, the deliberate failure and the checks. It counts one namespace. It is not a rate for normal traffic.

## What a pass proves

- The deployed Worker applies, fences, quarantines and answers inspections in the real account, and its schedule runs.
- One synthetic cell travels from a filer create to the object's own storage, and the time that took. `lag_ms` runs from the filer event to the applied receipt. R2 rounds that time to a second, and clock error adds to it.

It does not prove the issuer, its copy in parts or its repair, a cell written by a serving celld, a sustained tail, load, the five-second batch delay, the client switch or any real cell. The writer encodes LTX with celld's own library, without the daemon.

End the leases and stop the writer. Keep the stack, its state, the synthetic cells and the scratch directory until cleanup is approved.
