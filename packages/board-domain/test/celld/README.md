# Board on celld

`celld.test.ts` runs the Board proof Worker on an isolated `celld dev` node. It is skipped unless `CELLD_BIN` names a celld binary.

```sh
CELLD_BIN=/path/to/celld CELLD_SCRATCH="$TMPDIR/board-celld" \
  pnpm test --project board-domain packages/board-domain/test/celld/celld.test.ts
```

Pass `CELLD_UNPATCHED=1` against a `celld` build carrying the fixes for gaps 1–3 below to run the unpatched Alchemy bundle with native `workflows` bindings.

`CELLD_SCRATCH` defaults to the OS temp directory. Each run writes a fresh `board-celld-*` directory holding the Alchemy bundle, the celld project and `.celld/dev` store, both node logs and `progress.log`. celld dev binds the Worker to a free loopback port, its operator listener to `127.0.0.1:0`, and strips fleet bucket and listener variables from the node. The harness stops only the processes it started.

The harness takes Alchemy's own Cloudflare bundle (`<dotAlchemy>/bundles/*-BoardProofWorker/cloudflare-worker.js`), writes a `no_bundle` Wrangler config from its class exports, then:

1. Opens a channel, posts the thread root, creates the task and claims it with a 30-second lease.
2. Waits until TaskView shows the claim and the ArmClaimExpiry policy object has started.
3. Stops the node, then starts a new node on the same store before the lease ends. The new node must serve the same channel and claim from a new isolate.
4. Waits for the claim-expiry alarm on the new node to advance the epoch. It then checks that the stale epoch gets `ClaimLost`, ThreadView shows `ready`, and TaskView events replay `TaskCreated`, `TaskClaimed`, `ClaimExpired`, `CaughtUp`.

## Workarounds and the gaps behind them

The harness patches the bundle and config for four gaps. Each one should be fixed at its source and then dropped from the harness.

| # | Gap | Owner | Harness workaround |
| --- | --- | --- | --- |
| 1 | celld's import scanner (`crates/celld/js/modules.rs`, `IMPORT_RE`) only matches imports with `from`. The minified side-effect import `import"node:string_decoder";` gets no stub, so the Worker fails to instantiate. | celld | Remove that import. A side-effect import of a builtin does nothing. |
| 2 | celld rejects the dotted Workflow binding `Board.DomainBackfill` (`deploy.rs` `valid_binding`) and dotted vars, though it accepts dotted Durable Object bindings. Alchemy's Workflow handle requires a truthy env entry when the Worker starts. | celld (or Domain on non-Cloudflare hosts) | Bind the name to an empty `CelldWorkflowSlot` Durable Object class appended to the bundle. celld refuses two bindings to one class. Nothing calls the backfill: on Cloudflare, only a deploy starts it. |
| 3 | celld's `_readyInstance` is `async` and returns the Durable Object instance, so promise resolution reads `instance.then`. Alchemy's bridge returns a Proxy that treats every unknown property as an RPC method, `then` included. The instance therefore looks thenable, `then` never settles, and every Durable Object RPC hangs. | Either side: celld should not resolve a promise with the instance, and Alchemy's Proxy should not answer `then`. | Make the bridge Proxy return `undefined` for `then`. |
| 4 | Domain's outbox drain takes a 60-second storage lease. A node that stops mid-drain leaves the lease held. The next backstop drain sees the lease, returns without error and is not retried, so the staged row waits for the next commit on that aggregate. | Alchemy Domain | Before stopping node 1, wait until the ArmClaimExpiry object starts, then wait 3 seconds. The workerd test likewise waits for the persisted alarm. |
