/* oxlint-disable eslint/max-classes-per-file, eslint/no-redeclare -- PrDisposition schemas, commands, events and rejections form one contract. */
import { Aggregate, Command, Event, Rejection } from "@alchemy.run/domain";
import { DateTime, Match, Predicate, Schema } from "effect";

import { GitSha, Millis, Owner, RepoId, Text } from "./records.ts";

export const PrNumber = Schema.Int.check(
  Schema.isBetween({ maximum: 9_999_999_999, minimum: 1 })
);

export const PrId = Schema.String.check(
  Schema.isPattern(
    /^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/)?[A-Za-z0-9][A-Za-z0-9._-]{0,99}#[1-9][0-9]{0,9}$/u
  )
).pipe(Schema.brand("PrId"));

export type PrId = typeof PrId.Type;

export const prIdFor = (repo: RepoId, number: number): PrId =>
  PrId.make(`${repo}#${number}`);

export const Disposition = Schema.TaggedUnion({
  "closed-superseded": { successor: Schema.Union([PrId, GitSha]) },
  merged: { mergeSha: GitSha },
  "open-needs-triage": {},
  "retained-design-artifact": { location: Text },
  "transferred-to-desk": { desk: Text },
});

export type Disposition = typeof Disposition.Type;

export const DispositionTag = Schema.Literals([
  "open-needs-triage",
  "closed-superseded",
  "transferred-to-desk",
  "retained-design-artifact",
  "merged",
]);

const Target = { number: PrNumber, repo: RepoId };

const Decision = {
  actor: Owner,
  disposition: Disposition,
  headSha: GitSha,
  proof: Text,
};

export class PrDispositionRecorded extends Event("PrDispositionRecorded", {
  ...Target,
  ...Decision,
  at: Millis,
  previous: Schema.NullOr(DispositionTag),
}) {}

export class InvalidPrTarget extends Rejection("InvalidPrTarget", {}) {}

export class PrAlreadyMerged extends Rejection("PrAlreadyMerged", {
  mergeSha: GitSha,
}) {}

export class SelfSuccessor extends Rejection("SelfSuccessor", {}) {}

export class RecordPrDisposition extends Command("RecordPrDisposition", {
  events: [PrDispositionRecorded],
  input: { ...Target, ...Decision },
  rejects: [InvalidPrTarget, PrAlreadyMerged, SelfSuccessor],
  target: PrId,
}) {}

export const PrRecord = Schema.Struct({
  ...Target,
  ...Decision,
  at: Millis,
});

export type PrRecord = typeof PrRecord.Type;

export const PrSnapshot = Schema.NullOr(PrRecord);

export const foldPr = (
  _: PrRecord | null,
  {
    actor,
    at,
    disposition,
    headSha,
    number,
    proof,
    repo,
  }: PrDispositionRecorded
): PrRecord => ({ actor, at, disposition, headSha, number, proof, repo });

export const dispositionKey = (disposition: Disposition) =>
  Match.value(disposition).pipe(
    Match.tagsExhaustive({
      "closed-superseded": ({ successor }) => `closed-superseded:${successor}`,
      merged: ({ mergeSha }) => `merged:${mergeSha}`,
      "open-needs-triage": () => "open-needs-triage",
      "retained-design-artifact": ({ location }) =>
        `retained-design-artifact:${location}`,
      "transferred-to-desk": ({ desk }) => `transferred-to-desk:${desk}`,
    })
  );

export class PrDisposition extends Aggregate("PrDisposition", {
  commands: [RecordPrDisposition],
  decide: {
    RecordPrDisposition: (pr, decision, { id, now }) => {
      if (id !== prIdFor(decision.repo, decision.number)) {
        return new InvalidPrTarget({});
      }

      if (
        Predicate.isTagged(decision.disposition, "closed-superseded") &&
        decision.disposition.successor === id
      ) {
        return new SelfSuccessor({});
      }

      const unchanged =
        pr !== null &&
        pr.headSha === decision.headSha &&
        dispositionKey(pr.disposition) === dispositionKey(decision.disposition);

      if (unchanged) {
        return [];
      }

      if (pr !== null && Predicate.isTagged(pr.disposition, "merged")) {
        return new PrAlreadyMerged({ mergeSha: pr.disposition.mergeSha });
      }

      const { actor, disposition, headSha, number, proof, repo } = decision;

      return [
        new PrDispositionRecorded({
          actor,
          at: DateTime.toEpochMillis(now),
          disposition,
          headSha,
          number,
          previous: pr === null ? null : pr.disposition._tag,
          proof,
          repo,
        }),
      ];
    },
  },
  evolve: { PrDispositionRecorded: foldPr },
  id: PrId,
  initial: null,
  state: PrSnapshot,
}) {}
