# Work Domain

`@rat-king/work-domain` holds the coordination ledger that `pi-muster` kept in pane state and local JSON. It has three aggregates. `ScopeLock` grants write-scope leases, one instance per repository. `WorkspaceReceipt` follows a worker checkout from allocation to retirement. `PrDisposition` records what happened to each pull request. T3 Code workers, `pi-durable` peons and Herdr panes all write to the same ledger. The package depends on Alchemy Domain and `effect` only.

## Scope leases

`AcquireScope` takes an owner, worker type, branch, claim id, one to 64 repository-relative paths and a lease of one minute to four hours. A path claims itself and everything beneath it. `*` inside a segment matches any characters in that segment, and a `**` segment matches any number of segments. `*` or `**` alone claims the whole repository. Paths are case-sensitive. The schema refuses absolute paths, `.` and `..` segments, empty segments, backslashes and the glob forms `?`, `[]` and `{}`.

A request that overlaps a live lease fails with `ScopeConflict`. The rejection lists every holder it overlaps: owner, worker type, branch, held paths, epoch, expiry time and the overlapping path pairs. Live leases never overlap, including two leases from the same owner. If the same owner asks again for the same branch and path set, the lease is renewed under its original epoch and claim id. The renewal never shortens it.

Each grant takes the repository's next epoch. `RenewScope` and `ReleaseScope` need the owner, claim id and epoch. A wrong owner or claim id gets `ScopeLost("CredentialMismatch")`. A missing lease gets `ScopeLost("Unknown")`, and renewing a lapsed one gets `ScopeLost("Expired")`. Releasing a lease that no longer exists is a no-op, so retries are safe. `ArmScopeExpiry` schedules `ExpireStaleScopes` at each lease's deadline under `scope-expiry:<epoch>`. A renewal moves that alarm. An acquire also expires lapsed leases in the same append, so a dead worker cannot block a repository even if its alarm fires late.

`ActiveScopes` is the per-repository view of held leases. Between a deadline and the alarm that removes it, the view can still show a lapsed lease. `liveLeases(leases, now)` filters those out.

## Workspace receipts

Workspace ids are `repo:slug` (`workspaceIdForSlug`) or `path:<sha256 of host and path>` (`workspaceIdForPath`). The lifecycle is `AllocateWorkspace`, `MarkHarvested`, `MarkTranscriptRescued` and `RetireWorkspace`. `FlagOrphaned` marks a workspace that has lost its owner at any point before retirement. Allocating the same workspace again with identical fields is a no-op. Allocating it with different fields fails with `WorkspaceExists`. A rescue before any harvest fails with `WorkspaceNotHarvested`. After retirement, every command except a repeated retire fails with `WorkspaceClosed`.

`RetireWorkspace` carries the caller's fresh observation of the checkout. It fails with `WorkspaceUnsafe` and every applicable reason (`dirty`, `unpushed`, `unharvested`, `unrescued`) unless the caller forces it with a reason and proof. A forced retirement records the reasons it overrode.

## PR dispositions

A PR's id is `repo#number`. `RecordPrDisposition` records one of five dispositions with the head SHA, the actor and a proof note: `open-needs-triage`, `closed-superseded` (with a successor PR or commit), `transferred-to-desk`, `retained-design-artifact` or `merged` (with the merge SHA). A merged PR is final. A PR cannot supersede itself, and the id must match the repo and number. Recording the same disposition at the same head again is a no-op.

## Reads

`WorkspaceIndex` and `PrIndex` replay committed events into the `WorkStore` port. Each row carries `stream` and `seq`, so a replay applies nothing twice. `WorkMemory` is the in-memory adapter for tests and stories. A D1 adapter implements the same port. `OrphanedWorkspaces({ olderThan, repo })` pages through unretired workspaces that were flagged orphaned or last touched at or before `olderThan`, oldest first. `UntriagedPrs({ repo })` pages through PRs whose latest disposition is `open-needs-triage`, by number.

## Adapter duties

The model is not a deployment or a public API. An adapter must inject the verified owner on every command and authorize each read. It must also observe the checkout before it sends `RetireWorkspace`. No adapter exists yet: no MCP projection, no D1 store and no worker integration.

## Local qualification

```sh
pnpm test --project work-domain
```

The tests check overlap detection against a brute-force matcher over a bounded path universe, and drive `ScopeLock` through a fast-check model with alarm expiry. They also replay random workspace and PR histories against small models and cover query wiring with a story.

## Untested claims

- Alarm delivery on workerd or celld. The Cloudflare adapter path is the one `board-domain`'s workerd proof covers, and this package adds no host test.
- `workspaceIdForPath` stability across hosts.
- Query middleware and authorization, which belong to the adapter.
