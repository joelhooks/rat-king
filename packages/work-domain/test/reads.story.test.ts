import { Story } from "@alchemy.run/domain/Story";
import { it } from "@effect/vitest";
import { Layer, Schema } from "effect";

import {
  AllocateWorkspace,
  Branch,
  FlagOrphaned,
  GitSha,
  Host,
  OrphanedWorkspaces,
  PrDisposition,
  PrDispositionRecorded,
  prIdFor,
  RecordPrDisposition,
  UntriagedPrs,
  Work,
  workHandlers,
  WorkMemory,
  WorkspaceAllocated,
  WorkspaceOrphaned,
  WorkspacePath,
  WorkspaceReceipt,
  workspaceIdForSlug,
} from "../src/work.ts";
import { owners, repo } from "./fixtures.ts";

const committed = Story.then;

const story = Story.make(Work, {
  layer: workHandlers.pipe(Layer.provide(WorkMemory)),
});

const fields = (slug: string) => ({
  branch: Branch.make(`worker/${slug}`),
  host: Host.make("worker-host-a"),
  owner: owners[0],
  path: WorkspacePath.make(`/home/agent/Code/.worktrees/${slug}`),
  repo,
  workerType: "t3-worktree" as const,
});

const allocate = (slug: string) => new AllocateWorkspace(fields(slug));

const allocated = (slug: string, at: number) =>
  new WorkspaceAllocated({ ...fields(slug), at });

const Minutes = Schema.Int.check(
  Schema.isBetween({ maximum: 600, minimum: 1 })
);

it.effect.prop(
  "the orphan and untriaged queries read the projections their commands feed",
  [Minutes],
  ([minutes]) => {
    const stale = workspaceIdForSlug(repo, "stale");
    const fresh = workspaceIdForSlug(repo, "fresh");
    const pr = prIdFor(repo, 7);

    const triage = {
      actor: owners[1],
      disposition: { _tag: "open-needs-triage" as const },
      headSha: GitSha.make("d".repeat(40)),
      number: 7,
      proof: "open on GitHub with no owner",
      repo,
    };

    return story(
      Story.clock(0),
      Story.when(WorkspaceReceipt.ref(stale), allocate("stale")),
      committed(WorkspaceReceipt.ref(stale), allocated("stale", 0)),
      Story.advance(minutes * 60_000),
      Story.when(WorkspaceReceipt.ref(fresh), allocate("fresh")),
      committed(
        WorkspaceReceipt.ref(fresh),
        allocated("fresh", minutes * 60_000)
      ),
      Story.query(
        OrphanedWorkspaces,
        { olderThan: minutes * 60_000 - 1, repo },
        [{ id: stale }]
      ),
      Story.when(
        WorkspaceReceipt.ref(fresh),
        new FlagOrphaned({ actor: owners[2], reason: "thread archived" })
      ),
      committed(
        WorkspaceReceipt.ref(fresh),
        new WorkspaceOrphaned({
          actor: owners[2],
          at: minutes * 60_000,
          reason: "thread archived",
        })
      ),
      Story.query(OrphanedWorkspaces, { olderThan: 0, repo: null }, [
        { id: stale },
        { id: fresh },
      ]),
      Story.when(PrDisposition.ref(pr), new RecordPrDisposition(triage)),
      committed(
        PrDisposition.ref(pr),
        new PrDispositionRecorded({
          ...triage,
          at: minutes * 60_000,
          previous: null,
        })
      ),
      Story.query(UntriagedPrs, { repo }, [{ id: pr, number: 7 }])
    );
  }
);
