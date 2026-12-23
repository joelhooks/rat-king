# Deploy the standing projection

Mailbox cells still own leases and enforced retirements. The Issuer owns only the enumerable copy. `observedAt` records when the source captured standing, not a promise that a reader can acquire a lease. A missing or conflicting projection row is `unknown`. `recordRetired` still writes only the legacy index; it does not assert cell retirement and is not a source for the projection. The Issuer drops an index entry when it accepts unretired standing for that DID captured at or after the entry's `retiredAt`, so a holder who takes the lease again leaves no stale entry.

## Which names a projected directory read lists

`listNames` lists the names the Issuer registered. With the `names` view on, it also lists held names: DIDs that match `ISSUER_DID_TEMPLATE`, have a `name_state` row and were never registered, such as configured desks and reserved names. The Issuer refuses to register those, so a registered-only listing leaves them out even while their readers renew. Status filters and the default hiding of retired names use the held name's standing row. When a DID has a document in both `DID_DOCUMENTS` and the Issuer's own tables, the listing serves the configured one, as signer and peer lookups do, so a rotated key takes effect with the deploy. A held name needs a valid agent name, a readable standing row and a readable public document from either source. A name in `ISSUER_RESERVED` also needs its DID in `DID_DOCUMENTS`: that list holds names without DIDs, so a configured document is the server's only proof that the DID is the reserved one. A held name that fails any of these is left out on its own, the rest of the page is served, and the Issuer logs `Directory omits a held name` with the DID, the reason and `omitted`, the number of DIDs left out since it started. Each DID is logged at most once an hour, and only when a listing passes over it. Retired ones are not logged. A DID outside the template stays out, because the server cannot derive its name; `getStanding` still answers for it by DID. `snapshot=true` reads list only registered names, so inventory tools are unchanged.

`identity.getStanding` reads one DID's row. Any authenticated caller may use it. It follows the `names` view: degraded mode answers `retired` from the legacy index, otherwise `unknown`. A DID with no registration, configured document, standing row, cached document or retirement is `notFound` in every mode.

## How fresh is live

Every committed lease change (acquire, renew, release) and every retirement bumps the Mailbox revision and pushes it to the Issuer after commit. The outbox holds one row per Mailbox, so pushes that pile up coalesce into the newest. A failed push retries from the Mailbox alarm. The Issuer compares the stored expiry to its clock when it answers.

- Publish rate: the client renews at half the remaining lease, about every 150 seconds. A held name costs about 0.4 pushes a minute, and 200 held names about 1.3 a second. Client cadence sets that rate; the server does not cap it.
- `live` can outlast a crashed reader by the rest of its lease. The server caps a lease at 300 seconds, so that is at most five minutes. The Mailbox itself treats the name as held for the same time.
- After a clean release, `live` lasts until the push lands. If pushes keep failing, it ends at the old expiry, again within five minutes.
- A renewing reader reads `idle` only if its pushes fail past the last published expiry, about 150 seconds after the first missed push.

Names that hold leases need no backfill: their row exists or arrives with the next renewal. `unknown` on a registered name means it has not been held since the projection shipped and was not in the seed, or it has a same-revision conflict. The seed procedure below covers the first case.

## Before enabling a view: cover its enumeration signers

Use a verified offline Mailbox export and the Issuer auth snapshot or configured public documents. For each DID that signs `listNames`, `listRetired`, or snapshot, compare the cold Mailbox `didDocument` to the Issuer's binding/auth document and the Worker’s configured public DID documents. A signer found only in Mailbox needs its public document supplied before enabling its view. The first view switch also moves the other directory endpoints to Issuer-only auth, so qualify signers for any of those endpoints that callers still use before flipping the first switch. Match DIDs to names using the offline Issuer bindings or the configured DID template. The affected names depend on instance data; the repo and synthetic export do not identify them. No live directory scan or Mailbox lookup is needed.

Put the verified public documents in `DID_DOCUMENTS` (preserve the existing entries) or cold-backfill the Issuer auth copy with the verified seed. Include only public keys. Verify each signer with a bounded signed request against the no-wake path before widening traffic. Do not import standing from a pre-expand export; use the fresh post-expand capture below.

Cutover also gates every Mailbox signer lookup, not just directory endpoints. After it, a non-configured bearer-token signer without an Issuer document gets 401 `NotRegistered` and no Mailbox is woken. Before the flip, run the snapshot cross-check with `mailbox seed-documents` and check that its rerun seeds 0. Let normal traffic run through the read-through backfill, which writes each Mailbox-only signer's document to the Issuer when it authenticates. Then read `admin.listDocumentBackfills` and look for `Directory backfill refused` warnings (see `cli/README.md`). After the flip, a signer that gets 401 logs `Directory unregistered signer`. Recover it with `mailbox seed-from-mailbox --did ...` (see "After cutover, a known signer gets 401" in `cli/README.md`).

## Expand → seed → replay → cut over

1. Deploy the Worker with `RAT_KING_NAME_STATE_VIEWS` omitted. Do not restart celld. This release expands storage, enables revision pushes and adds the scheduled singleton ticket drain (one invocation per minute). The Nest manifest changes; use the authorized legacy Worker ship path if the prepared ship reports `ManifestChange`. Confirm the bundle version and cron installation. Omission on a fresh Issuer is temporary scanguard bootstrap: directory auth still falls back to the caller’s Mailbox, live/idle queries use the existing read budget, and retired inventory and snapshot keep their existing index readers. No signer backfill is needed to land expand.
2. Prepare signer coverage while bootstrap is active. New registrations, enrollments and operator document puts maintain the Issuer auth copy. A non-enumeration point request still uses its existing auth path.
3. Obtain a checkpointed **cold export captured after expand was serving**, with the durable Mailbox SQLite lineage verified by the backup operator. Put the latest verified database for each exported Mailbox actor beside a JSON manifest shaped as `{"observedAt":1234567890000,"mailboxes":[{"file":"example.sqlite","sha256":"<database digest>"}]}`. Paths are relative to the manifest. Use the manifest digest from the export receipt, not one recomputed solely to make validation pass. An old pre-expand backup cannot establish what changed between its capture and the first revisioned write.

   ```sh
   python3 stacks/nest/seed-name-state.py --manifest "$COLD_MANIFEST" \
     --sha256 "$VERIFIED_MANIFEST_SHA256" --out "$STANDING_SEED"
   ratking seed-name-state --file "$STANDING_SEED" --sha256 "$VERIFIED_SEED_SHA256"
   ```

   The exporter reads only offline SQLite. It checks file digests, SQLite integrity, actor identity and duplicates. The loader verifies the artifact and sends bounded signed batches to the Issuer with the same operator config as `ratking snapshot`. It cannot dispatch Mailbox calls. It is safe to rerun the same artifact after an interrupted batch. Do not fill missing rows from the `retired` index or wake them to seed.

4. Let concurrent revisions and due intent tickets replay. Older seed revisions cannot replace newer observations. Same-revision conflicts stay unknown until a higher revision arrives. Check seed coverage against the export (including the auth documents), backlog size/age, unresolved conflicts, and a named lease expiry/retire/clear canary. Confirm typed point routing and encrypted delivery still use cell truth. Run the many-page proof below against a throwaway worker on the exact target celld build. Do not enable views on a failing proof.
5. Check signer coverage, then enable `names`, `retired`, `snapshot` separately in the comma-separated `RAT_KING_NAME_STATE_VIEWS`, checking each before the next. Confirm a bounded signed directory request reaches the Issuer with the first enabled configuration. The Issuer records that configuration durably on a directory request or scheduled pass; merely editing deployment config is not a cutover receipt. Upgrade enumeration clients before enabling a view that can return the new `unknown` status. `snapshot` is a client composition of `listNames` and `listRetired`; it sends `snapshot=true` to both and uses its own switch. On the live target do not run whole-directory scans to qualify it; use the throwaway fixture for bulk checks and a bounded named canary for target readback.

Enable all three with `RAT_KING_NAME_STATE_VIEWS=names,retired,snapshot`. Authenticated `getPeerDocument` reports the effective `directory` mode, including `degraded` after cutover if the flag is omitted. Retired DIDs keep serving their keys and include retirement metadata; send and admission enforce the retirement.

Rollback is a Worker config update: remove only the affected view if keeping others enabled, or set `RAT_KING_NAME_STATE_VIEWS=degraded` to roll back every view. Degraded uses the legacy index and Issuer-only auth, with no Mailbox probes; live/idle cannot classify rows without a projection. Never omit the setting as a rollback. After the Issuer has seen any enabled view, the durable marker makes omission behave as degraded, even after restart. Leave tables, ticket drain and outbox intact. Do not restore an older Worker build that can wake cells on directory reads. Delete bootstrap, `scan_reads` and `ScanBudgetSpent` together in a separate **after cutover** change.

## Throwaway proof

```sh
CELLD_BIN=/absolute/path/to/celld ESBUILD_BIN=/absolute/path/to/esbuild \
  node apps/mailbox/test/cellwake-celld.ts
```

The test uses a local disposable project, loopback, signed requests, 6,200 issuer rows and already-due tickets. It checks both `/state` and the celld startup log for no Mailbox starts, then deliberately opens one named Mailbox as a positive control and checks that its committed lease reaches the Issuer. Never point this proof at a live mailbox.

## Known limits

- On celld, the cell writes the retry alarm through the storage transaction view, not `ctx.storage.setAlarm()` inside `transactionSync()`. The public root alarm API can yield past the synchronous transaction. The ordinary outgoing DO RPC stays in the originating event, where celld holds egress until durability is proven.
- Direct and retried retirement share the same ticket driver. For a named successor, the ticket records the resolved DID and expects a registered, unretired Mailbox. After an applied source reply (including a replay), it makes one named successor call. A lost reply leaves the ticket due. A definite missing or retired successor records the compensation decision before restoring the previous retirement, fenced by the source revision that applied the retire. An ambiguous compensation replays that recorded decision; it never overwrites a newer revision. A role successor keeps its existing route preflight. None of these point calls run on a directory request.
- A durable acquire-clear with failed wake-entry publication may take until the next named wake. It is not repaired by a directory read.
