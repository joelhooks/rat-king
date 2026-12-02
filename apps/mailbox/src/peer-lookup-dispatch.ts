/* oxlint-disable typescript/promise-function-async, anti-slop/no-reflect-get, anti-slop/no-runtime-typeof, anti-slop/no-object-parameters, anti-slop/no-unknown-returns -- Forward native DO members with their original receiver. */
import { Effect, Schema } from "effect";

import type { Bindings } from "./bindings.ts";
import type { LookupTrace } from "./peer-lookup-evidence.ts";

export interface LookupDocumentCell {
  readonly registeredDocument: () => Promise<string | undefined>;
}

export interface LookupDocumentMailbox {
  readonly getByName: (did: string) => LookupDocumentCell;
}

const Attempt = Schema.Literals(["none", "attempted"]);

const Reach = Schema.Struct({
  dispatch: Attempt,
  reachMissing: Schema.Boolean,
  wake: Attempt,
});

export type LookupReach = typeof Reach.Type;

const ObservedDocument = Schema.Struct({
  document: Schema.optional(Schema.String),
  wake: Attempt,
});

export interface LookupDispatchObservation {
  readonly candidate: string;
  readonly trace: LookupTrace;
}

const nativeMember = (target: object, key: PropertyKey): unknown => {
  const value: unknown = Reflect.get(target, key, target);

  if (typeof value === "function") {
    const bound: unknown = value.bind(target);

    return bound;
  }

  return value;
};

const didParts = /^(?<method>did:web:)(?<host>[^:]+)(?<path>.*)$/u;

const sameDid = (left: string, right: string) => {
  const a = didParts.exec(left)?.groups;
  const b = didParts.exec(right)?.groups;

  return (
    left === right ||
    (a !== undefined &&
      b !== undefined &&
      a.host?.toLowerCase() === b.host?.toLowerCase() &&
      a.path === b.path)
  );
};

export const observedOrOrdinary = <A>(
  trace: LookupTrace,
  observe: () => Promise<A>,
  ordinary: () => Promise<A>
) => {
  if (trace.reachMissing) {
    return ordinary();
  }

  return Effect.runPromise(
    Effect.tryPromise({
      catch: () => "unobservedBranch" as const,
      try: observe,
    }).pipe(
      Effect.matchEffect({
        onFailure: () => {
          trace.reachMissing = true;

          return Effect.promise(ordinary);
        },
        onSuccess: Effect.succeed,
      })
    )
  );
};

const observeStub = (
  stub: ReturnType<Bindings["MAILBOX"]["getByName"]>,
  trace: LookupTrace
) =>
  new Proxy(stub, {
    get: (target, key) => {
      if (key !== "registeredDocument") {
        return nativeMember(target, key);
      }

      return () =>
        observedOrOrdinary(
          trace,
          () =>
            Effect.runPromise(
              Effect.promise(() => target.observedRegisteredDocument()).pipe(
                Effect.flatMap(Schema.decodeUnknownEffect(ObservedDocument)),
                Effect.map(({ document, wake }) => {
                  if (wake === "attempted") {
                    trace.wake = "attempted";
                  }

                  return document;
                })
              )
            ),
          () => target.registeredDocument()
        );
    },
  });

const observeMailbox = (
  mailbox: Bindings["MAILBOX"],
  { candidate, trace }: LookupDispatchObservation,
  active: () => boolean
): Bindings["MAILBOX"] => {
  const named = new Map<string, string>();

  const mark = (did: string) => {
    const matches = sameDid(did, candidate);

    if (matches) {
      trace.otherDispatch = "attempted";
    }

    return matches;
  };

  const markId = (id: DurableObjectId, needsName: boolean) => {
    try {
      const name = id.name ?? named.get(id.toString());

      if (name !== undefined) {
        return mark(name);
      }

      if (id.equals(mailbox.idFromName(candidate))) {
        return mark(candidate);
      }
    } catch {
      trace.reachMissing = true;
    }

    trace.reachMissing ||= needsName;

    return false;
  };

  return new Proxy(mailbox, {
    get: (target, key) => {
      switch (key) {
        case "getByName": {
          return (...args: Parameters<Bindings["MAILBOX"]["getByName"]>) => {
            const matches = mark(args[0]);
            const stub = target.getByName(...args);

            return matches && active() ? observeStub(stub, trace) : stub;
          };
        }

        case "idFromName": {
          return (did: string) => {
            mark(did);
            const id = target.idFromName(did);
            named.set(id.toString(), did);

            return id;
          };
        }

        case "idFromString": {
          return (encoded: string) => {
            const id = target.idFromString(encoded);
            markId(id, false);

            return id;
          };
        }

        case "get": {
          return (...args: Parameters<Bindings["MAILBOX"]["get"]>) => {
            const matches = markId(args[0], true);
            const stub = target.get(...args);

            return matches && active() ? observeStub(stub, trace) : stub;
          };
        }

        case "jurisdiction": {
          return (...args: Parameters<Bindings["MAILBOX"]["jurisdiction"]>) =>
            observeMailbox(
              target.jurisdiction(...args),
              { candidate, trace },
              active
            );
        }

        default: {
          return nativeMember(target, key);
        }
      }
    },
  });
};

const observeAgent = (
  agent: NonNullable<Bindings["AGENT"]>,
  { candidate, trace }: LookupDispatchObservation
) =>
  new Proxy(agent, {
    get: (target, key) =>
      key === "getByName"
        ? (did: string) => {
            if (sameDid(did, candidate)) {
              trace.wake = "attempted";
            }

            return target.getByName(did);
          }
        : nativeMember(target, key),
  });

export const withLookupBindings = (
  env: Bindings,
  current: () => LookupDispatchObservation | undefined,
  active: () => boolean
) => {
  const mailboxes = new WeakMap<
    LookupDispatchObservation,
    Bindings["MAILBOX"]
  >();

  return new Proxy(env, {
    get: (target, key) => {
      if (key === "MAILBOX" || key === "AGENT") {
        const observation = current();

        if (observation !== undefined) {
          if (key === "MAILBOX") {
            const existing = mailboxes.get(observation);

            if (existing !== undefined) {
              return existing;
            }

            const observed = observeMailbox(
              target.MAILBOX,
              observation,
              active
            );

            mailboxes.set(observation, observed);

            return observed;
          }

          if (target.AGENT !== undefined) {
            return observeAgent(target.AGENT, observation);
          }
        }
      }

      const value: unknown = Reflect.get(target, key, target);

      return value;
    },
  });
};

export const lookupReach = (trace: LookupTrace): LookupReach => ({
  dispatch: trace.otherDispatch,
  reachMissing: trace.reachMissing,
  wake: trace.wake,
});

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

  trace.reachMissing ||= reach.reachMissing;
};

export const observeIssuerRead = <A>(
  trace: LookupTrace,
  observe: () => Promise<{ readonly value: A; readonly reach: LookupReach }>,
  ordinary: () => Promise<A>
) =>
  observedOrOrdinary(
    trace,
    () =>
      Effect.runPromise(
        Effect.promise(observe).pipe(
          Effect.flatMap(({ reach, value }) =>
            Schema.decodeUnknownEffect(Reach)(reach).pipe(
              Effect.map((decoded) => {
                recordCandidateReach(trace, decoded);

                return value;
              })
            )
          )
        )
      ),
    ordinary
  );
