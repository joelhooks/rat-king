/* oxlint-disable typescript/promise-function-async, anti-slop/no-reflect-get, anti-slop/no-runtime-typeof, anti-slop/no-object-parameters, anti-slop/no-unknown-returns -- A transparent Proxy must forward the runtime's native and dynamically exposed DO binding members with their original receiver. */
import { Effect } from "effect";

import type { LookupTrace } from "./peer-lookup-evidence.ts";

export interface LookupDocumentCell {
  readonly registeredDocument: () => Promise<string | undefined>;
  readonly observedRegisteredDocument?: () => Promise<{
    readonly document: string | undefined;
    readonly wake: LookupTrace["wake"];
  }>;
}

export interface LookupDocumentMailbox {
  readonly getByName: (
    did: string,
    options?: DurableObjectNamespaceGetDurableObjectOptions
  ) => LookupDocumentCell;
}

export interface LookupReach {
  readonly dispatch: LookupTrace["dispatch"];
  readonly wake: LookupTrace["wake"];
}

const bindingMember = (target: object, key: PropertyKey): unknown => {
  const value: unknown = Reflect.get(target, key, target);

  if (typeof value === "function") {
    const bound: unknown = value.bind(target);

    return bound;
  }

  return value;
};

export const withMailboxBinding = <
  E extends { readonly MAILBOX: LookupDocumentMailbox },
>(
  env: E,
  binding: () => E["MAILBOX"]
): E =>
  new Proxy(env, {
    get: (target, key) =>
      key === "MAILBOX" ? binding() : bindingMember(target, key),
  });

export const observeCandidateMailbox = <M extends LookupDocumentMailbox>(
  mailboxes: M,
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

  const port = new Proxy(mailboxes, {
    get: (target, key) => {
      if (key !== "getByName") {
        return bindingMember(target, key);
      }

      return (...args: Parameters<LookupDocumentMailbox["getByName"]>) => {
        const [did] = args;

        if (did !== candidate) {
          return target.getByName(...args);
        }

        dispatch = "attempted";
        onReach?.(reach());
        const cell = target.getByName(...args);

        const registeredDocument = () =>
          Effect.runPromise(
            Effect.gen(function* readCandidate() {
              if (cell.observedRegisteredDocument === undefined) {
                return yield* Effect.promise(() => cell.registeredDocument());
              }

              const result = yield* Effect.promise(
                () =>
                  cell.observedRegisteredDocument?.() ?? Promise.resolve(null)
              );

              if (result === null) {
                return yield* Effect.promise(() => cell.registeredDocument());
              }

              attemptedWake(result.wake);

              return result.document;
            })
          );

        return new Proxy(cell, {
          get: (stub, method) => {
            if (method === "registeredDocument") {
              return registeredDocument;
            }

            return bindingMember(stub, method);
          },
        });
      };
    },
  });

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
