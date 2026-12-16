import { Context, Effect, Match, Schema } from "effect";
import { createMachine, initialTransition, transition } from "xstate";

import { Alert } from "../../apps/billing-ingress/contracts.ts";
import type { AlertValue } from "../../apps/billing-ingress/contracts.ts";
import type { RelayFailure } from "./billing-failure.ts";
import { Sealed } from "./seal.ts";

export const hookRelayMachine = createMachine({
  context: {},
  id: "hook-relay",
  initial: "pending",
  states: {
    acked: { type: "final" },
    closed: { type: "final" },
    delivered: { on: { ACK: { target: "acked" } } },
    delivering: {
      on: {
        PRIMARY_REFUSED: { target: "refused" },
        SETTLED: { target: "delivered" },
        SUBMIT: { target: "sending" },
      },
    },
    held: { type: "final" },
    noticed: { on: { ACK: { target: "closed" } } },
    pending: { on: { SEALED: { target: "delivering" } } },
    refused: { on: { NOTICED: { target: "noticed" } } },
    sending: {
      on: {
        COPY_REFUSED: { target: "delivering" },
        REFUSED: { target: "refused" },
        RETRY: { target: "held" },
        SUCCESS: { target: "delivering" },
      },
    },
  },
});

export const DeliveryRole = Schema.Literals(["to", "cc"]);

export const HookDelivery = Schema.Struct({
  code: Schema.optionalKey(Schema.Int),
  role: DeliveryRole,
  sealed: Sealed,
  state: Schema.Literals(["pending", "sent", "refused", "dropped"]),
});

export const JOURNAL_VERSION = 2;

const LegacyJournalEntry = Schema.Struct({
  alert: Alert,
  deliveries: Schema.Array(HookDelivery).check(Schema.isMinLength(1)),
  wake: Schema.Boolean,
});

export const HookJournalEntry = Schema.Struct({
  ...LegacyJournalEntry.fields,
  version: Schema.Literal(JOURNAL_VERSION),
});

export type HookJournalEntryValue = typeof HookJournalEntry.Type;

export const StoredJournalEntry = Schema.Union([
  HookJournalEntry,
  LegacyJournalEntry,
]);

export const StoredJournalJson = Schema.fromJsonString(StoredJournalEntry);

export const reloadEntry = (
  stored: typeof StoredJournalEntry.Type
): HookJournalEntryValue | undefined => {
  if ("version" in stored) {
    return stored;
  }

  const [primary, ...copies] = stored.deliveries;

  if (primary === undefined || primary.state === "pending") {
    return undefined;
  }

  return {
    ...stored,
    deliveries: [
      primary,
      ...copies.map((copy) =>
        copy.state === "pending" ? { ...copy, state: "dropped" as const } : copy
      ),
    ],
    version: JOURNAL_VERSION,
  };
};

export const reconcileCopies = (
  entry: HookJournalEntryValue,
  copies: readonly string[]
): HookJournalEntryValue => ({
  ...entry,
  deliveries: entry.deliveries.map((delivery) =>
    delivery.role === "cc" &&
    delivery.state === "pending" &&
    !copies.includes(delivery.sealed.to)
      ? { ...delivery, state: "dropped" as const }
      : delivery
  ),
});

export interface WakeIntent {
  readonly wakeReason: "to" | "quiet" | "cc";
  readonly woke: boolean;
}

export const intentFor = (
  role: typeof DeliveryRole.Type,
  wake: boolean
): WakeIntent => {
  if (role === "cc") {
    return { wakeReason: "cc", woke: false };
  }

  return wake
    ? { wakeReason: "to", woke: true }
    : { wakeReason: "quiet", woke: false };
};

export const sendEvent = (code: number, role: typeof DeliveryRole.Type) =>
  Match.value(code).pipe(
    Match.when(0, () => "SUCCESS" as const),
    Match.when(3, () => "RETRY" as const),
    Match.orElse(() =>
      role === "cc" ? ("COPY_REFUSED" as const) : ("REFUSED" as const)
    )
  );

export class HookRelay extends Context.Service<
  HookRelay,
  {
    readonly load: (
      id: string
    ) => Effect.Effect<HookJournalEntryValue | undefined, RelayFailure>;
    readonly save: (
      entry: HookJournalEntryValue
    ) => Effect.Effect<void, RelayFailure>;
    readonly seal: (alert: AlertValue) => Effect.Effect<
      {
        readonly wake: boolean;
        readonly deliveries: readonly {
          readonly role: typeof DeliveryRole.Type;
          readonly sealed: typeof Sealed.Type;
        }[];
      },
      RelayFailure
    >;
    readonly send: (
      sealed: typeof Sealed.Type,
      intent: WakeIntent
    ) => Effect.Effect<number, RelayFailure>;
    readonly ack: (id: string) => Effect.Effect<void, RelayFailure>;
    readonly notice: (
      id: string,
      code: number
    ) => Effect.Effect<void, RelayFailure>;
    readonly refused: (
      id: string,
      to: string,
      code: number
    ) => Effect.Effect<void>;
  }
>()("Hooks.Relay") {}

export const relayHookAlert = Effect.fn("Hooks.relayAlert")(
  function* relayHookAlert(alert: AlertValue) {
    const relay = yield* HookRelay;
    let [state] = initialTransition(hookRelayMachine);
    let entry: HookJournalEntryValue | undefined = yield* relay.load(alert.id);

    if (entry === undefined) {
      const sealed = yield* relay.seal(alert);

      entry = {
        alert,
        deliveries: sealed.deliveries.map((delivery) => ({
          ...delivery,
          state: "pending" as const,
        })),
        version: JOURNAL_VERSION,
        wake: sealed.wake,
      };
      yield* relay.save(entry);
    }

    [state] = transition(hookRelayMachine, state, { type: "SEALED" });

    const closeRefused = (code: number) =>
      Effect.gen(function* noticeThenAck() {
        yield* relay.notice(alert.id, code);
        [state] = transition(hookRelayMachine, state, { type: "NOTICED" });
        yield* relay.ack(alert.id);
        [state] = transition(hookRelayMachine, state, { type: "ACK" });

        return "refused" as const;
      });

    const [primary] = entry.deliveries;

    if (primary?.state === "refused") {
      [state] = transition(hookRelayMachine, state, {
        type: "PRIMARY_REFUSED",
      });

      return yield* closeRefused(primary.code ?? 2);
    }

    for (const [index, delivery] of entry.deliveries.entries()) {
      if (delivery.state !== "pending") {
        continue;
      }

      [state] = transition(hookRelayMachine, state, { type: "SUBMIT" });

      const code: number = yield* relay.send(
        delivery.sealed,
        intentFor(delivery.role, entry.wake)
      );

      [state] = transition(hookRelayMachine, state, {
        type: sendEvent(code, delivery.role),
      });

      if (state.matches("held")) {
        return "retry";
      }

      const settled: "sent" | "refused" = code === 0 ? "sent" : "refused";
      const deliveries: HookJournalEntryValue["deliveries"] = entry.deliveries;
      const terminal = state.matches("refused");

      entry = {
        ...entry,
        deliveries: deliveries.map((item, position) => {
          if (position === index) {
            return { ...item, code, state: settled };
          }

          return terminal && item.state === "pending"
            ? { ...item, state: "dropped" as const }
            : item;
        }),
      };
      yield* relay.save(entry);

      if (code !== 0) {
        yield* relay.refused(alert.id, delivery.sealed.to, code);
      }

      if (state.matches("refused")) {
        return yield* closeRefused(code);
      }
    }

    [state] = transition(hookRelayMachine, state, { type: "SETTLED" });
    yield* relay.ack(alert.id);
    [state] = transition(hookRelayMachine, state, { type: "ACK" });

    return state.value;
  }
);
