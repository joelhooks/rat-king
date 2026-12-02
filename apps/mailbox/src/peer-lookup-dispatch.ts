/* oxlint-disable typescript/promise-function-async -- Candidate Durable Object RPC adapters. */
import { Context, Effect } from "effect";

import type { LookupTrace } from "./peer-lookup-evidence.ts";

export const LookupWakeAttempt = Context.Reference<Effect.Effect<void>>(
  "Mailbox/LookupWakeAttempt",
  { defaultValue: () => Effect.void }
);

export interface LookupDocumentCell {
  readonly registeredDocument: () => Promise<string | undefined>;
  readonly observedRegisteredDocument?: () => Promise<{
    readonly document: string | undefined;
    readonly wake: LookupTrace["wake"];
  }>;
}

export interface LookupDocumentMailbox {
  readonly getByName: (did: string) => LookupDocumentCell;
}

export interface LookupReach {
  readonly dispatch: LookupTrace["dispatch"];
  readonly wake: LookupTrace["wake"];
}

export const observeCandidateMailbox = (
  mailboxes: LookupDocumentMailbox,
  candidate: string,
  onReach?: (reach: LookupReach) => void
) => {
  let dispatch: LookupReach["dispatch"] = "none";
  let wake: LookupReach["wake"] = "none";
  const reach = (): LookupReach => ({ dispatch, wake });

  const attemptedWake = (value: LookupReach["wake"]) => {
    if (value === "attempted") {
      wake = "attempted";
      onReach?.(reach());
    }
  };

  const port = {
    getByName: (did: string) => {
      if (did !== candidate) {
        return mailboxes.getByName(did);
      }

      dispatch = "attempted";
      onReach?.(reach());
      const cell = mailboxes.getByName(did);

      return {
        registeredDocument: () =>
          Effect.runPromise(
            Effect.gen(function* readCandidate() {
              if (cell.observedRegisteredDocument === undefined) {
                attemptedWake("attempted");

                return yield* Effect.promise(() => cell.registeredDocument());
              }

              const result = yield* Effect.promise(
                () =>
                  cell.observedRegisteredDocument?.() ?? Promise.resolve(null)
              ).pipe(
                Effect.tapCause(() =>
                  Effect.sync(() => {
                    attemptedWake("attempted");
                  })
                )
              );

              if (result === null) {
                attemptedWake("attempted");

                return yield* Effect.promise(() => cell.registeredDocument());
              }

              attemptedWake(result.wake);

              return result.document;
            })
          ),
      };
    },
  };

  return { port, reach };
};

export interface LookupDispatchObservation {
  readonly candidate: string;
  readonly trace: LookupTrace;
}

export const recordCandidateReach = (
  trace: LookupTrace,
  reach: LookupReach
) => {
  if (reach.dispatch === "attempted") {
    trace.otherDispatch = "attempted";
  }

  if (reach.wake === "attempted") {
    trace.wake = "attempted";
  }
};
