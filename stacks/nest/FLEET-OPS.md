# Fleet operations

The nest CLI loads its settings from one private JSON file selected by `RAT_KING_STAGE_CONFIG`. Other application settings do not fall back to environment variables. `stage-config.ts` owns the schema; unknown fields are refused. Keep the file and state directory outside this repository.

The JSON contains:

- `runtime`: the named settings declared by `RuntimeConfig`. Arrays and booleans are JSON values, not shell strings. `HOME` and the inventory location are explicit. Publication metadata is explicit; the desk sets the approved commit before cutover. Listener approval, offline planning and recovery remain separate settings.
- `comms` is retired. It pointed at the legacy Muster network's route receipts and quarantine, which Rat King replaced. Older stage files may still contain it; the loader ignores it and warns.
- Optional `mintHost`: the SSH target, Node executable, DID and secret-store entry name. Omit it when minting is not authorized.

A private launcher only needs to select the JSON and execute `stacks/nest/cli.ts` with its arguments. It no longer exports individual settings.

## Commands

| Command | Behavior |
| --- | --- |
| `health [--previous file]` | Existing read-only host health and stderr summary. |
| `ship` | Fetch main, require its successful publication-fence workflow, and deploy changed commits serially. |
| `ship-plist` | Print the launchd plist using configured paths. Never install or load it. |
| `doctor` | Inspect each configured host’s selected Pi config, issuer executable/script arguments, document files and service-issuer identity lease. Print sanitized fail reasons; exit nonzero on failure. |
| `digest` | Read-only host health. Append one JSON line to the configured state's `health.jsonl` and print that line. Read the last history line for the previous health sample. |
| `provision` | Forward mailbox provisioning flags. Without `--secret`, substitute the agent label into `RAT_KING_AGENT_SECRET_TEMPLATE`. |
| `mailbox` | Forward any mailbox CLI command and flags under the same configuration. |
| `mint-host` | Generate signing/agreement keys on the configured target. Refuse an existing secret-store entry. Send private keys only through target-local stdin to the secret store. Print only the DID after successful storage. |
| `send` | Send one signed-plaintext message as a send-only script identity. Needs only this host's pi.json and secret store, not the stage config. See [Script sends](#script-sends). |
| `seal` | Resolve recipients and seal signed plaintext without submitting it. Print one JSON journal for durable replay. See [Durable sends](#durable-sends). |
| `send --as <identity-secret> --sealed -` | Submit bare sealed envelope JSON from stdin without re-sealing. Print its receipt. |
| `drain`, `ack` | Read or acknowledge script inbox messages. See [DRAIN.md](DRAIN.md). |

Digest and `ops-digest` carry no comms counts. They counted the legacy Muster network's route receipts and quarantine files, which no longer exist. Lost and stuck mail shows in the `mail.stranded/*`, `reader.absent/*` and `readers.stuck` alarms; a reader's own quarantine shows in the Rat King `status` action. `done-bar` was retired with them. A failed measurement does not append a successful digest.

## Directory inventory and lease scans

Use `ratking snapshot --out <new-directory>` for a complete inventory. With the configured operator document, it reads the issuer index without waking Mailbox cells. The retirement list reflects that index, not live cell state. A lease reacquire can leave an indexed retirement visible until named recipient resolution or explicit unretire clears it. Backfilled rows retain their indexed values, and older rows may lack the optional `updatedAt` until their next issuer retirement write.

Name, retirement and snapshot enumeration do not open Mailbox cells. An enabled standing view classifies projected leases at read time; unseeded or conflicting names are `unknown`. The degraded view reads only the issuer index and cannot classify live or idle. Follow [the standing projection runbook](../../apps/mailbox/NAME-STATE.md) to seed, qualify and cut over each view.

## Script sends

Cron jobs and launchd monitors send through a dedicated **send-only identity**, for example `acme/alert-cron`. It is never a desk's name. `send` never claims a name, starts a reader or takes a lease; it leases the identity key for one minute, signs, sends and exits.

```sh
node stacks/nest/cli.ts send --as <identity-secret> --to <project/row> [--cc <name>]... --summary <line> --body <text | ->
```

- `--as` names the identity's secret-store entry. The sender name comes from the identity's DID through the host's DID template (`didTemplate` in pi.json) or its `reserved` table, never from a flag. An identity whose DID maps to no name is refused.
- `--to` and `--cc` resolve like pi-ratking: the local directory first, then the DID template and the mailbox's public document. Aliases in `reserved` apply.
- `--summary` is one line of 1 to 280 characters. `--body -` reads the body from stdin.
- The payload matches pi-ratking's signed plaintext (`from`, `to`, `cc`, `summary`, `thread`, `kind: "message"`), so a Pi renders it as summary, then sender. Recipients verify the sender name against its DID.
- Settings come from `RATKING_CONFIG`, else `$HOME/.config/rat-king/pi.json`: `endpoint`, `serviceDid`, `didTemplate`, `reserved`, `directory` and `secretsCommand`.

| Exit | Meaning | Output |
| --- | --- | --- |
| `0` | Every recipient's mailbox accepted the message. | stdout: one JSON line `{"id","seq","to"}` for the primary recipient. |
| `2` | Refused. Retrying will not help until something changes. | stderr: `NOT DELIVERED: <code>. <reason>`. Codes: `UnknownName`, `Retired` (the reason names the current row when there is a successor), `Unauthorized`, `Self`, `Partial` (names who already accepted; do not resend to them), `NoIdentity`, `NotConfigured`, `Usage`, `NotAttempted`, or the mailbox's own rejection code. |
| `3` | Transport failed or admission is unconfirmed. | stderr: `NOT SENT: <reason>` when nothing reached a mailbox (safe to retry), or `UNCERTAIN: <reason>` when the message may have landed (a resend can duplicate it). Uncertain admission retries the same envelope for about 90 seconds first; the mailbox treats a repeat as the same message. |

### Durable sends

A durable job must save its sealed envelope before submitting it. Ordinary `send` seals again on each invocation, so a crash retry can deliver a duplicate. Use the split commands:

```sh
node stacks/nest/cli.ts seal --as example_job_identity \
  --to acme/inbox --body "Job complete" --summary "Job result"

# Save seal's complete output privately, and confirm durable persistence first.
# Send only its envelope value, as Mischief's Rat King adapter does.
jq -c '.envelope' /private/job/sealed.json \
  | node stacks/nest/cli.ts send --as example_job_identity --sealed -
```

Version 1 seals **one recipient**. `--cc` is refused; ordinary `send` still supports CC. `seal` accepts `--body -` for stdin and optional `--summary`, `--thread <tid>` and `--reply-to <tid>`. Without a summary, that payload field is absent. Without a thread, the payload thread equals the envelope's messageId. `--reply-to` marks the payload as a reply and signs the reference to the resolved recipient's DID. `--thread` is independent; pass the original thread when replying within an existing conversation.

Seal stdout is exactly one JSON line with `messageId`, `to` and `envelope`:

```json
{
  "messageId": "3mxmfmbk52a6q",
  "to": "acme/inbox",
  "envelope": {
    "aad": {
      "messageId": "3mxmfmbk52a6q",
      "recipientDid": "did:web:acme.inbox.agents.example.invalid",
      "recipientKeyId": "did:web:acme.inbox.agents.example.invalid#encryption",
      "senderDid": "did:web:acme.job.agents.example.invalid"
    },
    "ciphertext": { "$bytes": "<signed-message bytes in base64>" },
    "enc": { "$bytes": "AA==" },
    "suite": { "aeadId": 0, "kdfId": 0, "kemId": 0 },
    "version": 1
  }
}
```

This shows the shape, not a submit-ready signature. Actual output contains complete signed bytes. `messageId` is the sealed TID and the reply target. No expiry is set. Seal can read public documents and update the local directory cache, but never submits a network message or acquires a reader lease.

The caller owns persistence. Save the complete output in private durable storage and confirm it is durable before sending. Do not pipe seal straight into send for a crash-safe job. Signed plaintext is readable; keep the journal outside the checkout and public logs.

`send --sealed -` accepts **bare envelope JSON**, not seal's wrapper. It accepts only `--as` and `--sealed -`, verifies `senderDid` against the leased identity before writing, and does not look up names or re-seal. The envelope values and signed bytes are preserved; JSON whitespace and key order do not affect the server's canonical admission comparison.

| Exit | Meaning | Output / next action |
| --- | --- | --- |
| `0` | Accepted, including identical replay. | stdout: one `{"id","seq"}` line; replay returns the original receipt. |
| `2` | Terminal refusal, including `UnknownName`, `Retired`, `Expired`, `Unauthorized`, `Self`, invalid envelope or missing identity. | stderr: `NOT DELIVERED: <code>. <reason>`. Fix the cause rather than blindly retrying. |
| `3` | Transport failed or admission is unconfirmed. | stderr starts with `NOT SENT:` or `UNCERTAIN:`. Retry later with the **same saved envelope**, never re-seal. |
| `5` | Different canonical bytes under an admitted sender DID and TID. Terminal caller bug. | stderr exactly: `NOT DELIVERED: Conflict (409). Different bytes under an admitted tid; terminal caller bug. Do not re-seal or retry this envelope.` |

Submission makes one attempt; the durable caller owns retry timing. Replaying the unchanged envelope after exit 3 is safe even if the first request landed. The real CLI test exercises `seal → send → send` with invented identities and an isolated fake mailbox, checking the same output keys Mischief reads.

### Provision a script identity

The operator mints it once, on the operator host, the same way a Pi on that host mints its own name through the command issuer: generate keys into the secret store, then register the public document at the DID the template gives the name. The agent label and secret name must avoid `/` and `.`, so pass the template DID for `<project>.<row>` explicitly:

```sh
nest.sh provision --agent acme-alert-cron \
  --did did:web:acme.alert-cron.agents.example.invalid \
  --secret rat_king_script_acme-alert-cron_identity
```

The printed DID must equal the template applied to `acme.alert-cron`; then recipients see the sender as `acme/alert-cron`. Use the `rat_king_script_<project>-<row>_identity` secret name for scripts. The `ratking` client resolves a name by checking `rat_king_fleet_agent_<project>.<row>_identity` first, then `rat_king_script_<project>-<row>_identity`. It does not search arbitrary secret names. A script key must match the requested name's DID; colliding hyphenated labels do not grant another name access.

Unlike `nest.sh send --as`, which takes an explicit secret name, every `ratking --as` flag takes a Rat King name:

```sh
ratking send --as acme/alert-cron --to acme/acme-desk --summary "disk alarm" --body "disk 91% on worker"
ratking whoami --as acme/alert-cron
ratking doctor --as acme/alert-cron
```

`whoami` and `doctor` report the selected secret. When both keys exist, the fleet-agent key wins. Starting a Pi as this name also reuses the existing script key, so keep script names separate from reader names to avoid sharing an identity unintentionally.

### Run it from cron on another host

The host needs a checkout of this repository, Node, a working pi.json (any host already running pi-ratking has one) and the identity in its own secret store. Copy the key over stdin only; it never touches argv, a file or a log:

```sh
secrets lease rat_king_script_acme-alert-cron_identity --ttl 1m --client-id provision \
  | ssh <cron-host> 'secrets add rat_king_script_acme-alert-cron_identity'
```

Then the cron line, with an absolute Node and a `HOME` so pi.json and the secret store resolve:

```cron
*/5 * * * * HOME=/home/ops PATH=/usr/local/bin:/usr/bin:/bin /usr/local/bin/node /home/ops/rat-king/stacks/nest/cli.ts send --as rat_king_script_acme-alert-cron_identity --to acme/acme-desk --summary "disk alarm" --body "disk 91% on worker" >> /home/ops/alert-cron.log 2>&1 || echo "rat king send exit $?" >> /home/ops/alert-cron.log
```

The stage config and operator key never leave the operator host. On the operator host itself, `nest.sh send …` runs the same command.

## Continuous deployment

The optional `ship` config owns the source checkout, private release directory, receipts, checkpoint, polling interval, GitHub repository, bot executable, launchd paths and notification identity/names. `ship-plist` prints a plist; the desk installs it. No job is installed by these commands or by this packet.

The Effect loop drives the pinned XState cycle: idle → fetching → waiting-ci → deploying, with failed holding a failed SHA. Each cycle fetches main. It requires the newest GitHub Actions fence check to pass and verifies that its workflow run belongs to the exact main SHA and the publication-fence workflow. Each candidate gets a detached private clone and frozen dependency install before the existing deploy action runs. The loop never checks out or resets the operator's source tree.

Successful and failed SHAs are checkpointed. A checkpoint is pessimistically written before deployment, so an interrupted attempt cannot silently redeploy the same SHA after process restart. Maintenance-busy and restart-policy exclusions defer the candidate, not fail it. The checkpoint stores its retry deadline. Each poll still fetches main; a newer SHA supersedes the deferred one. An unchanged deferred SHA skips install/deploy until its deadline. Each completed attempt records start/end epoch seconds, result, whether celld restarted, and restart duration. Failed commands retain `stderrTail`: a bounded projection of public causes, provider frames and error codes. Raw stderr, paths, schema inputs and unrecognized text are withheld rather than written to receipts. Uncertain restart outcomes remain null rather than being reported as no restart. One loop runs one deployment at a time; the desk owns the single launchd job and coordination with manual deploys.

Restarting deploys include celld changes and storage-unit changes that cascade through Requires. There is no minimum interval between restarts and the restart marker never defers a candidate. A restart is deferred (retry in 60 seconds) only while the backup unit (`ship.restart.backupUnit`, default `rat-king-mailbox-backup.service`) is `active` or `activating`, because a celld restart mid-backup loses mail (the gen97 incident); the refusal names what failed, why and the next call. `RAT_KING_SHIP_RESTART_OVERRIDE=<reason>` in the ship job's environment skips that backup deferral and records the reason in the deploy receipt (`override`); it is off by default. Only ship restarts write the marker; manual restarts and backups never do. The `ship.churn` alarm warns, without blocking, when ship receipts show more than `ship.restart.churnLimit` (default 3) celld restarts in 24 hours. Optional `window` uses `startHourUTC` inclusive and `endHourUTC` exclusive; it can wrap midnight. Equal endpoints allow all hours. `noticeSeconds` defaults to 60. Allowed restarting candidates send one signed plaintext pre-notice to the configured recipients, wait that delay, then recheck policy and maintenance. A failed pre-notice defers the restart. In-place mailbox swaps skip the restart policy and notice.

### Store sync after a publish

The object store writes without waiting for the disk, so after a power cut or a kernel crash the last seconds of writes can be missing. For a new Worker version that means celld could start the old version again. Right after `celld deploy` the ship service therefore runs `sync -f` on the store's data folder on the mail host. That call writes out everything waiting for that file system, not only the store's own files.

- It never holds a release for more than 2 minutes and never fails one. The mail host answers after at most 100 seconds. `timeout` ends the sync after 120 seconds; a sync stuck in the kernel may stay longer, and the release goes on without it.
- The receipt's `storeSync` holds the start (`at`), `durationSeconds`, the `outcome` and a `reason`: `synced`, `failed`, `unfinished`, or `skipped` between 09:30 and 13:45 UTC, when the nightly backup runs. `failed` and `unfinished` also log a `STORE_SYNC` warning and add it to the ship note.
- An apply that publishes no new version doesn't sync. Neither does a deploy by hand, without the ship service.

### Which build may follow which

Each signed request carries a login token that works once. A build records used tokens in one or more tables of `AuthTokens`. Two builds catch each other's used tokens only if they share a table, and celld may run the previous code beside the new code for about a minute after a deploy. So every deploy checks the order before it changes anything:

- `loginTables` in `apps/mailbox/src/mailbox-declaration.ts` names the tables a build writes. The version endpoint reports it. A build that reports none counts as writing only `tokens`.
- `login-order.json` in `RAT_KING_STATE_DIR` lists the builds. A build is written down before it is published and confirmed after the deploy succeeds. Until a later build is confirmed, or the mailbox answers with one that wasn't running before, an unconfirmed build counts as one that may still be running.
- A build that shares a table with every build that may still be running, or that ran in the last 5 minutes, goes out at once. A build that writes both tables always does.
- If the other build has stopped but less than 5 minutes ago, the deploy waits. The ship service gets a deferred receipt with the time and retries the same commit by itself. A manual deploy stops and names the time.
- If the other build may still be running, the deploy is refused. The text names it, the risk and the next step. Usually that is a revert back to the release that writes both tables. `git revert` needs `-m 1` for a merge commit in that range.

To go ahead despite a refusal or a wait, write the full commit into `login-order-override` in the state directory. It works for that commit only, the receipt records it under `override`, and the next successful deploy of any commit removes the file. A used login may then work a second time for about a minute. The ship service holds a refused commit as failed, and it reads its checkpoint only when it starts: stop the service, clear `failed` in the ship checkpoint and start it again, or it won't try that commit again.

A missing or damaged record doesn't stop a deploy while the mailbox answers. If the record and the answer are both missing, the deploy goes ahead and logs `LOGIN_ORDER_UNCHECKED`. The mailbox may still answer with the build before the last changeover, so an answer naming a build that ended less than 5 minutes ago doesn't count. A jump of the host clock can shorten the wait. `restore-snapshot` starts whichever build the backup held, without this check. The record is read again right before publishing, so of two deploys at the same time the second is judged against the first. That doesn't cover every overlap: still don't deploy by hand while the ship service is deploying. The Cloudflare stack doesn't have this check.

**Don't deploy a commit from before this check by hand once a release that writes only `tokens_by_expiry` is out.** Such a commit doesn't run the check, so nothing stops it, and used logins could work a second time. Revert to the release that writes both tables instead. If it has happened, the next deploy that runs the check learns the running build from the mailbox.

Worker/config files stage before service lifecycle commands. The ship preflight stages both celld and storage declarations before any service control, then the existing unit reconcile reloads systemd before restart. A changed existing declaration must match its qualified prior owner hash; foreign drift and identity replacements are refused. Interrupted creation of the two mailbox staging files can transfer ownership from the prior persisted Deployment only when exact path, prior content hash, mode 600 and private inventory-owned parents match. Other files and foreign drift retain the matching-file adoption refusal. Helper script hashes are readiness dependencies, not process restart inputs. Process input or unit declaration changes can restart the process; helper readiness changes cannot. Old helper-inclusive fingerprints project onto those same process inputs without forcing a migration restart. Operator bundles use the entrypoint directory as esbuild working directory, so candidate clone paths do not change bytes.

The actual target/dependency start or restart rechecks maintenance under the backup lock. Marker timestamps are epoch seconds at the control boundary, not deployment start. Receipts measure the target systemd ActiveExit-to-ActiveEnter monotonic interval, including drain and dependency startup. InvocationID distinguishes an actual transition from an idempotent start. Uncertain outcomes remain null. The existing post-start listener gates remain. Celld also runs an ExecStartPre gate that waits up to 30 seconds for an authenticated S3 bucket HEAD to return 200. Start order alone is not readiness. Dependency-cascade starts are coalesced only if InvocationID changed, the staged declaration is loaded, and Linux process readback proves the running binary, command arguments and environment match the desired inputs. Unproven matches keep the explicit restart rather than suppressing a necessary change. A real storage restart may still include storage startup time; the desk must verify its full downtime before enabling the loop.

Notifications use the existing mailbox contract, in-memory identity leases and signed plaintext payloads so the operator feed can read them. The payload contains only deployment SHA/result and restart facts, never keys or private configuration. Names, sender identity secret and directory come from private config. Optional `ship.notify.config` selects Pi config; otherwise the existing Pi settings port uses configured HOME. The notifier reuses Pi Directory resolution, including reserved names/aliases and configured public documents, and resolves all targets before sending. A rejected note logs the candidate SHA, recipient, underlying failure tag and sanitized reason; schema inputs are withheld and key-shaped tokens are redacted. Notification failure never triggers a second deployment. The desk must verify notification identity/name mapping during installation. Existing listener approval must be explicit in JSON before starting the job. Set metadata to the landed commit, print the plist from that checkout, and install only one job.

`stage.json` selects doctor hosts through `doctor.primary` and `doctor.secondary`. Each accepts optional `config` (Pi JSON path) and `node` (Node executable); secondary requires `ssh`. Omitted config paths use that host’s `RATKING_CONFIG`, then `$HOME/.config/rat-king/pi.json`. No instance path lives in code. Issuer arguments that look like paths or script/config filenames are checked without running the issuer. Service issuers lease and validate their configured host identity for one minute without printing it. Missing or unreadable references, absent doctor host configuration, malformed config and unavailable collectors make digest `fail`. Fail reasons use host labels and reference indices, not configuration values.

Removing a key from the stage schema ships as expand, then contract. Expand: add the key to `RETIRED_KEYS` in `stage-config.ts`, so a live `stage.json` that still carries it decodes and logs a warning naming it and saying to remove it. Contract, one release later: delete it from `RETIRED_KEYS` so the strict decode refuses it. An unknown key is always refused, because typos must stay loud. Never delete a key from the schema in the same release the live file still carries it: the ship job would crash-loop on the decode.

The desk owns cutover. Code readiness does not authorize deployment, restarting readers, or minting keys. A mint failure after storage may leave an identity present; inspect the target before retrying. There is no automatic key rotation or mint retry.
