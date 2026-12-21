import { providers as cloudflareProviders } from "@alchemy.run/cloudflare";
import { providers as domainProviders } from "@alchemy.run/domain/Cloudflare";
import * as Test from "@alchemy.run/test/Vitest";
import { expect } from "@effect/vitest";
import {
  Branch,
  ClaimId,
  Disposition,
  GitSha,
  Host,
  Owner,
  prIdFor,
  RepoId,
  ScopePath,
  workspaceIdForSlug,
  WorkspacePath,
} from "@rat-king/work-domain";
import { ConfigProvider, Effect, Layer, Redacted } from "effect";
import { uuidV4Unsafe } from "effect/crypto/SecureRandom";
import { FetchHttpClient, HttpClient } from "effect/http";

import { workClientHttp } from "../src/work-api.ts";
import WorkWorker from "../src/work-worker.ts";

const directory = `.alchemy/work-host-${uuidV4Unsafe()}`;

const { test } = Test.make({
  dev: true,
  dotAlchemy: directory,
  providers: Layer.merge(cloudflareProviders(), domainProviders()),
  sidecar: false,
});

const token = "synthetic-work-host-token";

const repo = RepoId.make("acme/widget");

const workerA = Owner.make("acme/t3-worker-a");

const workerB = Owner.make("acme/t3-worker-b");

const sha = GitSha.make("c".repeat(40));

test.provider(
  "the bundled WorkWorker cold-boots, enforces bearer auth, locks overlapping scopes, and projects workspaces and PRs into D1",
  (stack) =>
    Effect.gen(function* bootWorkWorker() {
      // @effect-diagnostics-next-line anyUnknownInErrorContext:off -- ScratchStack erases provider errors; local bundled-runtime test closes them with orDie.
      const worker = yield* stack.deploy(WorkWorker).pipe(Effect.orDie);
      const url = yield* Effect.fromNullishOr(worker.url).pipe(Effect.orDie);
      const root = url.endsWith("/") ? url.slice(0, -1) : url;

      const health = yield* HttpClient.get(`${root}/healthz`);

      expect(health.status).toBe(200);

      const unauth = yield* HttpClient.get(`${root}/`);

      expect(unauth.status).toBe(401);

      const api = yield* workClientHttp(root, Redacted.make(token));

      const firstScope = yield* api.AcquireScope(repo, {
        branch: Branch.make("worker/a"),
        claimId: ClaimId.make("claim-a"),
        owner: workerA,
        paths: [ScopePath.make("apps/web/**")],
        ttlMillis: 300_000,
        workerType: "t3-worktree",
      });

      expect(firstScope.reply.lease?.epoch).toBe(1);

      const conflictExit = yield* Effect.exit(
        api.AcquireScope(repo, {
          branch: Branch.make("worker/b"),
          claimId: ClaimId.make("claim-b"),
          owner: workerB,
          paths: [ScopePath.make("apps/web/src/page.ts")],
          ttlMillis: 300_000,
          workerType: "t3-worktree",
        })
      );

      expect(conflictExit._tag).toBe("Failure");

      const wsId = workspaceIdForSlug(repo, "orphan-check");

      const wsReceipt = yield* api.AllocateWorkspace(wsId, {
        branch: Branch.make("worker/orphan-check"),
        host: Host.make("worker-host-a"),
        owner: workerA,
        path: WorkspacePath.make("/work/acme/widget/orphan-check"),
        repo,
        workerType: "t3-worktree",
      });

      const prId = prIdFor(repo, 99);

      const prReceipt = yield* api.RecordPrDisposition(prId, {
        actor: workerA,
        disposition: Disposition.cases["open-needs-triage"].make({}),
        headSha: sha,
        number: 99,
        proof: "opened from runtime test",
        repo,
      });

      const orphans = yield* api.OrphanedWorkspaces(
        { olderThan: Number.MAX_SAFE_INTEGER, repo },
        { atLeast: wsReceipt, take: 10 }
      );

      expect(orphans.entries).toHaveLength(1);
      expect(orphans.entries[0]?.id).toBe(wsId);

      const untriaged = yield* api.UntriagedPrs(
        { repo },
        { atLeast: prReceipt, take: 10 }
      );

      expect(untriaged.entries).toHaveLength(1);
      expect(untriaged.entries[0]?.id).toBe(prId);

      return yield* Effect.void;
    }).pipe(
      Effect.scoped,
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ WORK_OPERATOR_BEARER: token })
      )
    )
);
