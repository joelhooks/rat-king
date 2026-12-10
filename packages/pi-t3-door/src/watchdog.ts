import { Clock, Effect, Schema } from "effect";

import { localView, normalClient } from "./adapter.ts";
import type { AppView } from "./adapter.ts";
import { Id } from "./contract.ts";
import { readPrivate } from "./host.ts";
import { loadConfig, openLedger } from "./ledger.ts";
import type { Ledger } from "./ledger.ts";

export const observeDoor = (view: AppView, ledger: Ledger, notBefore: string) =>
  Effect.gen(function* observeClientMessages() {
    const now = yield* Clock.currentTimeMillis;
    ledger.health(now);
    const snapshot = yield* view.followMessages();

    for (const message of snapshot.messages) {
      if (
        message.role !== "user" ||
        Date.parse(message.createdAt) < Date.parse(notBefore) ||
        normalClient(message)
      ) {
        continue;
      }

      if (ledger.anomaly(message.id)) {
        const id = Schema.is(Id)(message.id) ? message.id : "invalid-id";
        yield* Effect.logWarning(
          `T3 door observed a message outside the normal client source fields (${id})`
        );
      }
    }
  });

export const openWatchdog = (configPath: string) => {
  const config = loadConfig(configPath);

  const view = localView(config, () =>
    readPrivate(config.readTokenFile).trim()
  );

  const ledger = openLedger(config);

  return {
    check: observeDoor(view, ledger, config.notBefore),
    close: ledger.close,
  };
};
