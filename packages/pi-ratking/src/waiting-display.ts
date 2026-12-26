import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { WaitingList as List } from "@rat-king/ratking-client/ratking";
import { Effect, Result } from "effect";

type Show = (list: List) => Effect.Effect<boolean>;

interface Notice {
  readonly content: string;
  readonly customType: string;
  readonly details: { readonly messages: List["messages"] };
  readonly display: true;
}

export const waitingDisplay =
  (
    session: () => () => readonly SessionEntry[],
    send: (notice: Notice, delivery: { readonly triggerTurn: boolean }) => void
  ): Show =>
  (list) =>
    Effect.gen(function* display() {
      const entries = session();
      const customType = "ratking_waiting_list";
      const details = { messages: list.messages };

      const sent = yield* Effect.try(() => {
        send(
          { content: list.content, customType, details, display: true },
          { triggerTurn: list.triggerTurn }
        );
      }).pipe(Effect.result);

      if (Result.isFailure(sent)) {
        return false;
      }

      let delay = 50;

      for (;;) {
        if (session() !== entries) {
          return false;
        }

        if (
          entries().some(
            (entry) =>
              entry.type === "custom_message" &&
              entry.customType === customType &&
              entry.display &&
              entry.content === list.content &&
              entry.details === details
          )
        ) {
          return true;
        }

        yield* Effect.sleep(delay);
        delay = Math.min(2000, delay * 2);
      }
    });
