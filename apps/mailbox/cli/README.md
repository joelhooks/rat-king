# Mailbox CLI

The CLI and network consumers use `@rat-king/mailbox-client`. Build one Node module with pinned esbuild:

```sh
RAT_KING_CLI_OUTPUT=/tmp/mailbox.mjs node apps/mailbox/cli/build.ts
node /tmp/mailbox.mjs --help
```

Supply the public documents file, endpoint and service DID through `RAT_KING_DOCUMENTS`, `RAT_KING_ENDPOINT` and `RAT_KING_SERVICE_DID`. Inventory stays outside the repository. Each HTTP call mints a fresh, method-bound, 60-second ES256 service-auth JWT. The audience is the service DID plus `#mailbox`.

## Provision an agent

`register --did <did> --document <public-json>` registers an externally held identity without minting or exporting its keys. It refuses private material anywhere in the document and requires its id to match `--did`. It uses the existing operator configuration and the idempotent `putDidDocument` route.

`enroll-host --did <host did> --document <public-json>` enrolls a host as a Pi name issuer through `identity.enrollHost`, signed by `RAT_KING_OPERATOR_IDENTITY`. It applies the same public-document checks as `register`. Mint the host identity on the host itself, for example with `identity`, and copy only its public document to the operator.

`provision` keeps both P-256 private keys in `agent-secrets`. `RAT_KING_OPERATOR_IDENTITY` names an identity JSON secret authorized by the server's `OPERATOR_DIDS` binding. The command leases it to register the agent's public DID document.

```sh
node /tmp/mailbox.mjs provision --agent example --did did:web:example.invalid
node /tmp/mailbox.mjs provision --agent example --did did:web:example.invalid --secret example_identity
```

The default secret name is `rat_king_agent_<agent>_identity`. Agent names start with a lowercase letter and contain lowercase letters, digits, underscores or hyphens, up to 63 characters. Explicit secret names contain letters, digits, underscores or hyphens and start with a letter or digit, up to 128 characters. `agent-secrets` itself requires a nonempty name; these narrower rules keep our labels safe for CLI use.

Existing secrets are reused, never rotated. A different DID stops the command without replacing either key. New identity JSON goes only to `secrets add <name>` on stdin. The command prints only `{ did, secret, document }`, with public JWKs. An identical registered document succeeds; a different document returns `DocumentConflict` and exits nonzero. If registration fails after local keys were stored, the keys remain for a safe retry.

`--secrets-config` and `--secrets-socket` select an isolated `agent-secrets` store and daemon for testing. They apply to operator and agent leases and additions alike. Private identity values never appear in argv, repository files, process output or failure diagnostics.

## Mark a mailbox read

With an operator identity, pass the directory-resolved recipient DID and a reviewed **admission sequence cutoff**, not the message count:

```sh
node /tmp/mailbox.mjs mark-read --did <recipient-did> --through <admission-seq>
```

The command appends normal read receipts for up to 500 pending admissions through the cutoff. It does not inject mail or touch leases. Check `marked` and repeat with the same cutoff only while `more` is true. It preserves history and cannot mark newer admissions. Run this only with approval for that recipient and cutoff.

## Name retirement

```sh
node /tmp/mailbox.mjs retire --name example/row --successor example/row-2
node /tmp/mailbox.mjs unretire --name example/row
node /tmp/mailbox.mjs retired
```

These call the issuer's `identity.retireName`, `identity.unretireName` and `identity.listRetired`, signed by `RAT_KING_OPERATOR_IDENTITY`. The issuer resolves the name through its own bindings, then its DID template, and refuses reserved names, roles and names without a registered public document. While a reader holds the name's lease, `retire` refuses `LeaseLive`; only the name's own DID may retire itself under a live lease. After `retire`, the mailbox refuses direct mail to that DID with `Retired`, and the message names the successor. Repeating `retire` replaces the successor. The receipt's `unread` counts the letters nobody acknowledged, also those a reader took but never showed, and names up to 20 senders; when it is missing they couldn't be counted, and the name is retired all the same. The name's own identity acquiring its lease clears the retirement. `unretire` clears it by hand and reports whether anything was cleared. The name's own DID and the host that registered it may also call these methods.

```sh
node /tmp/mailbox.mjs successor set --name example/row --successor example
```

`successor set` calls `identity.setSuccessor`. It re-points a name that is already retired, keeps `retiredAt` and `by`, and stamps `updatedAt`. It never retires, unretires or takes a lease, so a batch can call it once per name. Repeating it with the same successor changes nothing. The successor may be a row or a role. It refuses `NotRetired` for a live name, `UnknownName` for a successor that is neither, and `RoleUnresolved` when the successor's chain leads back to the name or needs more than 3 hops.

## Retired directory backfill

```sh
node /tmp/mailbox.mjs record-retired --file ./retired-names.txt --batch-size 100 --pause-ms 1000
```

Use this only with a separately verified list of retired mailbox names. The file contains one name per line; blank lines are ignored. The command validates the whole file before sending, then calls `identity.recordRetired` in sequential batches of at most 100 names, with a pause between batches. It prints one JSON result per batch, with each name marked `recorded`, `already` or `unknown`. A failed request stops the run; rerunning the file is safe because existing index rows are unchanged.

This operator-only procedure writes the issuer's retired directory index. It never reads a mailbox, checks a lease or changes mailbox retirement. New rows use the call time and operator identity, with no successor. Unknown names are not written. It can hide a live name if the input is wrong, so it is not a replacement for `retire`. `unretire` still clears both mailbox retirement and the index. The `retired` command and recipient resolution still inspect mailbox retirement; they are not cell-free bulk verification tools.

## Directory document seed

```sh
node /tmp/mailbox.mjs seed-documents --snapshot ./snapshot-dir --dry-run
node /tmp/mailbox.mjs seed-documents --snapshot ./snapshot-dir
```

Run this before directory cutover. `--snapshot` is a bundle written by `ratking snapshot --out`. The command reads `names.json` and `retired.json` and refuses either file if it contains a private JWK field (`d`) anywhere. It keeps live names only: those not marked `retired` and not listed in `retired.json`. It asks the Issuer which of their DIDs already have directory documents through the operator-only `admin.getDirectoryDocuments`, 100 DIDs per call, and wakes no Mailbox. Missing documents go through `admin.seedNameState` as document-only rows, at most 100 per batch, and no standing is written. When the Issuer holds a different document for a DID, the command lists its names under `conflictNames` and never overwrites it.

The command prints one JSON receipt with `runId`, `snapshot`, `totals` (`names`, `retired`, `dids`), `missing`, `alreadyPresent`, `conflicts` and `seeded`. `--dry-run` writes nothing; it prints the same counts and `conflictNames`, so conflicts can be decided before any write. A rerun over the same snapshot seeds 0. If a batch fails, the error says how many documents were seeded before it, and rerunning is safe.

After cutover, a bearer token whose `iss` has no Issuer document is refused with 401 `NotRegistered` before any Mailbox is woken, and `getPeerDocument` refuses an unregistered DID with 404 `NotRegistered`. With the views flag set, an Issuer failure on the signer path is 503 with no wake. The flag is never removed after cutover. Before cutover, both paths still fall back to the caller's Mailbox; on the signer path that includes a failed or unbound Issuer, which logs a warning instead of refusing.

### Read-through backfill

The snapshot holds only names the Issuer already binds, and every bound name carries a document, so a seed from it normally finds nothing missing. It serves as a cross-check. The signers at risk are DIDs that authenticate but are in neither `names` nor `issuer_documents`. Before cutover, each Mailbox signer lookup that finds a document writes it through to the Issuer. The write succeeds at most once per DID per isolate. A failed or timed-out write is retried after 30 seconds, so lookups within that window make no Issuer call. Lookups share no in-flight call across requests; two concurrent cold lookups may each make one write, and the Issuer answers the second with `present`. The write never overwrites a different document; that case logs `Directory backfill refused`. It never fails authentication either; a failed write logs `Directory backfill failed`. A DID the backfill refuses to write is skipped, counted under its reason and logged as `Directory backfill skipped` with `did` and `reason`. The reasons are `retired` (the name is in the Issuer retired index), `id-mismatch` (the Mailbox document names another DID), `private-key` (it carries `privateKeyJwk` or `privateKeyMultibase`) and `undecodable`. Each new document gets a row in `document_backfills`. Documents keep their extra fields such as `service` and `alsoKnownAs`. Conflicts compare keys only.

Read the count and DIDs with `node /tmp/mailbox.mjs document-backfills`. It pages the operator-only `admin.listDocumentBackfills` and prints `{total, skipped, skippedByReason, backfills: [{did, backfilledAt}]}`, where `skippedByReason` maps each reason to its count. A skipped DID gets 401 after cutover until its Mailbox document is fixed; find it with the `Directory backfill skipped` log. After cutover there is no backfill.

The cutover check is cached per isolate. A cut-over answer lasts for the isolate's life, because the marker is durable. A not-yet answer is rechecked after 30 seconds. Each request makes its own Issuer call while the cache is cold; only plain timestamps are shared between requests. After cutover, a signer the Issuer knows is cached for 60 seconds, so its repeated auths in that window make no Issuer call. A miss is never cached. Every per-isolate memo (the cutover answers, backfill retry times, known signers and logged unregistered signers) holds at most 10,000 entries and drops the oldest first. Every Issuer call on the signer path (the cutover check, the document lookup and the backfill) times out after 2 seconds. Before cutover a timeout falls back to the Mailbox with a warning. After cutover it is 503 with no wake.

### After cutover, a known signer gets 401

A signer the backfill never saw has no Issuer document, so after cutover its bearer tokens get 401 `NotRegistered`. The Worker logs `Directory unregistered signer` with the `did` annotation, once per DID per isolate (a DID evicted from the 10,000-entry memo can log again).

1. Grep the Worker logs for `Directory unregistered signer` and collect the DIDs that should still authenticate.
2. Run `node /tmp/mailbox.mjs seed-from-mailbox --did <did> [--did <did> ...] --dry-run`. The dry run writes nothing. Both modes wake each distinct DID's Mailbox to read its registered document. You must choose a mode; omitting the flag is a usage error.
3. Replace `--dry-run` with `--no-dry-run` to write: `node /tmp/mailbox.mjs seed-from-mailbox --did <did> [--did <did> ...] --no-dry-run`. The operator-only `admin.seedFromMailbox` caches the documents through the same conflict-safe path as the backfill, at most 100 DIDs per call. The receipt lists `seeded`, `alreadyPresent`, `conflicts`, `retired`, `invalid` (the Mailbox document is unreadable or names another DID) and `noMailboxDocument`.
4. Rerun it. Every DID seeded in step 3 should now be in `alreadyPresent`, and the signer authenticates on its next request.

A conflict is never overwritten; decide it by hand. Setting the views flag to `degraded` does not fix a 401. Degraded is still cutover for the signer path.

## Roles

```sh
node /tmp/mailbox.mjs role set example --target example/row --role 'Example project desk'
node /tmp/mailbox.mjs role delete example
node /tmp/mailbox.mjs role list --json
```

A role is a stable name that senders address. The issuer resolves it to its target row at accept time, so the row behind it can change without senders changing. `role set` is an idempotent upsert through `identity.setRole`; the role line is one line of at most 120 characters. It refuses `NameCollision` for a bound, reserved or retired name, except a self-role (name equals target), which labels an existing row or reserved name without redirecting it. It refuses `UnknownName` for a target that is not a registered row. `role list` pages through `identity.listRoles` and prints every role.

Senders call `identity.resolveRecipient` before sealing. A role forwards to its target and a retired name with a successor forwards to the successor, for at most 3 hops. The client seals to the final row and sends `resolvedFrom`, which the mailbox checks again at accept time and records on the receipt and the traffic entry. A cycle or a longer chain refuses `RoleUnresolved`; a chain that ends at a retired name with no successor refuses `Retired`. Both name the chain.

## File identities for existing proofs

```sh
node /tmp/mailbox.mjs identity --as example --did did:web:example.invalid
```

`identity` creates the two keys once in `~/.config/rat-king/agents/<agent>.jwk`, with mode 600. It prints only the public document. A different DID or unsafe permissions stops the command. This file custody remains a proof-only shortcut. Provisioning does not use it. The existing `--from` and `--as` flags select these file identities.

## Messages

```sh
node /tmp/mailbox.mjs send --from example --to did:web:recipient.invalid --body 'proof message' --urgent
node /tmp/mailbox.mjs send --from example --to did:web:recipient.invalid --record packages/lexicon/test/fixtures/desk-item.json
node /tmp/mailbox.mjs list --as example --after-seq 0 --limit 50
node /tmp/mailbox.mjs list --as example --cursor '<cursor from previous page>'
node /tmp/mailbox.mjs open --as example --file /tmp/envelope.json
```

`send` requires exactly one of `--body` or `--record`. The record path reads a JSON desk item, answer or update, validates its generated codec and seals that JSON as the envelope body. Shared fixtures contain invented data; private cards stay outside this repository. The standalone record-input suite runs with `pnpm exec vitest run --config apps/mailbox/cli/vitest.config.ts`.

`send` can take `--lease-id` and `--generation` together when the sender holds a lease. `--urgent` is signed inside the encrypted payload. `list` prints the generated wire format, including byte wrappers. Follow every cursor with the other parameters unchanged, then checkpoint `throughSeq`. Save a message event's `envelope` field for `open`. `open` decrypts, verifies the application signature and bound metadata, then prints sender DID, TID, body, optional reply and urgent fields, and `verified: true`. Failed verification never prints a verified body.

## Lease and delivery

```sh
node /tmp/mailbox.mjs lease acquire --as example --session-id '<harness session>' --expires-at '<future RFC3339 timestamp>'
node /tmp/mailbox.mjs lease renew --as example --lease-id '<leaseId>' --generation 1 --expires-at '<future RFC3339 timestamp>'
node /tmp/mailbox.mjs lease resolve --as example --did did:web:example.invalid
node /tmp/mailbox.mjs deliver --as example --sender did:web:sender.invalid --tid '<message TID>' --lease-id '<leaseId>' --generation 1
node /tmp/mailbox.mjs ack --as example --sender did:web:sender.invalid --tid '<message TID>' --lease-id '<leaseId>' --generation 1
node /tmp/mailbox.mjs lease release --as example --lease-id '<leaseId>' --generation 1
```

Use the lease ID and generation returned by acquire, not fixed values. Acquire refuses an unexpired holder unless the same DID supplies the current leaseId and generation as crash-handover proof. A changed sessionId alone is not proof. The server clamps expiry to five minutes. Renew, release, deliver and ack require the current fence. Deliver records runtime dispatch; ack means the recipient has durably taken the message in, not that the agent turn finished. Neither polling nor watching performs either operation.

## Network package

`layer(config)` requires only Effect 4.0.1's `HttpClient.HttpClient`, normally supplied by `FetchHttpClient.layer` from `effect/http`. `RatKingMailbox` exposes send, list, poll, watch, open, deliver, ack, lease and DID registration. `poll` gathers every page of one snapshot. `watch(afterSeq, fence)` sends auth as the first WebSocket frame and waits for the first notice as the authentication-ready barrier before listing. It catches up on every later notice and emits nonempty batches. Tokens never enter the URL. Consumers checkpoint a batch only after processing it.

Transport drops reconnect with jittered exponential backoff capped at five seconds. Server close codes 4409 (stale lease) and 4401 (auth failure) stop the stream even before readiness. Codes 4408 (first-frame timeout) and 4503 (the mailbox could not check the sign-in) are transient and retry, as do normal and abnormal transport closes. Reacquire authority and start a new watcher from the consumer's last checkpoint. Interruption closes the owned socket. `WebSocketPort` permits tests to replace Node 24's global WebSocket.

Crypto remains **unreviewed**. No deployment or production-readiness claim is made by this packet.
