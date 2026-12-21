# Work Host & MCP Surface (`@rat-king/work-host`)

Portable Cloudflare Workers and `celld` host for `@rat-king/work-domain`, paired with a typed MCP tool surface for T3 Code workers, `pi-durable` peons, and Herdr panes.

## Architecture

- **`WorkWorker` (`src/work-worker.ts`)**: Hosts `ScopeLock`, `WorkspaceReceipt`, `PrDisposition`, `ArmScopeExpiry`, `ActiveScopes`, `WorkspaceIndex`, `PrIndex`, `OrphanedWorkspaces`, and `UntriagedPrs` over Alchemy Domain Durable Objects and a replaceable SQLite/D1 read index (`WorkIndexDatabase`).
- **Fail-closed auth (`src/work-auth.ts`)**: Every command, view, and query requires `Authorization: Bearer <WORK_OPERATOR_BEARER>` checked in constant time (`timingSafeEqual`). Missing or empty configuration denies all traffic. Only `GET /healthz` is unauthenticated and returns liveness JSON with zero domain data.
- **Divergent-replay protection (`migrations/0001_work.sql`)**: `work_workspace_events` and `work_pr_events` key every row by `stream:seq` with SQLite `BEFORE INSERT` triggers that abort divergent payloads at an existing position.
- **MCP surface (`src/work-mcp.ts`, `bin/ratking-work-mcp.ts`)**: Projects 12 tools (`work_acquire_scope`, `work_renew_scope`, `work_release_scope`, `work_active_scopes`, `work_allocate_workspace`, `work_harvest_workspace`, `work_rescue_transcript`, `work_retire_workspace`, `work_flag_orphaned`, `work_orphaned_workspaces`, `work_record_pr`, `work_untriaged_prs`), automatically injecting the verified caller `owner` on every write.

## Verification

```sh
pnpm test --project work-host
```

Runs:

1. SQLite migration, divergent-replay trigger, cursor pagination, and Rung 1 wipe-and-replay parity (`test/work-sql.test.ts`).
2. Full MCP toolkit surface over in-process `Work` (`test/work-mcp.test.ts`).
3. Bundled `WorkWorker` cold-boot under local workerd + D1 + 401 refusal + HTTP round-trips (`test/work-worker.runtime.test.ts`).
