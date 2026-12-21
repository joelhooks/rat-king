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
  reach: Reach,
});

export interface LookupDispatchObservation {
  readonly candidate: string;
  readonly trace: LookupTrace;
}

const nativeMember = (target: object, key: PropertyKey) => {
  const value: unknown = Reflect.get(target, key, target);

  if (typeof value === "function") {
    return (...args: readonly unknown[]) => {
      // oxlint-disable-next-line anti-slop/no-reflect-apply -- Invoke the original receiver without looking up a remote RPC named bind.
      const result: unknown = Reflect.apply(value, target, args);

      return result;
    };
  }

  return value;
};

const didParts = /^(?<method>did:web:)(?<host>[^:]+)(?<path>.*)$/u;

export const sameLookupDid = (left: string, right: string) => {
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

const observeStub = (
  stub: ReturnType<Bindings["MAILBOX"]["getByName"]>,
  { candidate, trace }: LookupDispatchObservation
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
              Effect.promise(() =>
                target.observedRegisteredDocument(candidate)
              ).pipe(
                Effect.flatMap(Schema.decodeUnknownEffect(ObservedDocument)),
                Effect.map(({ document, reach }) => {
                  recordCandidateReach(trace, reach);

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
  observation: LookupDispatchObservation,
  active: () => boolean
): Bindings["MAILBOX"] => {
  const { candidate, trace } = observation;
  const named = new Map<string, string>();

  const mark = (did: string) => {
    const matches = sameLookupDid(did, candidate);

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
            mark(args[0]);
            const stub = target.getByName(...args);

            return active() ? observeStub(stub, observation) : stub;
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
            markId(args[0], true);
            const stub = target.get(...args);

            return active() ? observeStub(stub, observation) : stub;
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
) => {
  const named = new Map<string, string>();

  const mark = (did: string) => {
    if (sameLookupDid(did, candidate)) {
      trace.wake = "attempted";
    }
  };

  const markId = (id: DurableObjectId, needsName: boolean) => {
    try {
      const name = id.name ?? named.get(id.toString());

      if (name !== undefined) {
        mark(name);
      } else if (
        agent.idFromName !== undefined &&
        id.equals(agent.idFromName(candidate))
      ) {
        mark(candidate);
      } else {
        trace.reachMissing ||= needsName;
      }
    } catch {
      trace.reachMissing = true;
    }
  };

  return new Proxy(agent, {
    get(target, key) {
      switch (key) {
        case "getByName": {
          return (did: string) => {
            mark(did);

            return target.getByName(did);
          };
        }

        case "idFromName": {
          return (did: string) => {
            mark(did);
            const id = target.idFromName?.(did);

            if (id !== undefined) {
              named.set(id.toString(), did);
            }

            return id;
          };
        }

        case "idFromString": {
          return (encoded: string) => {
            const id = target.idFromString?.(encoded);

            if (id === undefined) {
              trace.reachMissing = true;

              return id;
            }

            markId(id, false);

            return id;
          };
        }

        case "get": {
          return (id: DurableObjectId) => {
            markId(id, true);

            return target.get?.(id);
          };
        }

        default: {
          return nativeMember(target, key);
        }
      }
    },
  });
};

const observedMethods = new Set<PropertyKey>([
  "get",
  "getByName",
  "idFromName",
  "idFromString",
  "jurisdiction",
]);

const scopedNamespace = <A extends object>(
  namespace: A,
  current: () => LookupDispatchObservation | undefined,
  observe: (observation: LookupDispatchObservation) => A
) => {
  const scopes = new WeakMap<LookupTrace, A>();

  return new Proxy(namespace, {
    get(target, key) {
      if (!observedMethods.has(key)) {
        return nativeMember(target, key);
      }

      return (...args: readonly unknown[]) => {
        const observation = current();
        let binding = target;

        if (observation !== undefined) {
          binding = scopes.get(observation.trace) ?? observe(observation);
          scopes.set(observation.trace, binding);
        }

        const method: unknown = Reflect.get(binding, key, binding);

        if (typeof method !== "function") {
          throw new TypeError("Missing Durable Object namespace method");
        }

        // oxlint-disable-next-line anti-slop/no-reflect-apply -- Forward each native namespace method with its own receiver and arguments.
        const result: unknown = Reflect.apply(method, binding, args);

        return result;
      };
    },
  });
};

export const withLookupBindings = (
  env: Bindings,
  current: () => LookupDispatchObservation | undefined,
  active: () => boolean
) => {
  const mailbox = scopedNamespace(env.MAILBOX, current, (obs) =>
    observeMailbox(env.MAILBOX, obs, active)
  );

  const hosted = env.AGENT;

  const agent =
    hosted === undefined
      ? undefined
      : scopedNamespace(hosted, current, (obs) => observeAgent(hosted, obs));

  return new Proxy(env, {
    get(target, key) {
      if (key === "MAILBOX") {
        return mailbox;
      }

      if (key === "AGENT") {
        return agent;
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
