import { Effect, FileSystem, Option, Path, Schema } from "effect";

import { cutoff, resolutions } from "./ask-resolutions.ts";
import type { Owner } from "./ask-resolutions.ts";
import { AskJournal } from "./asks.ts";
import { Settings } from "./config.ts";
import { didFor, provisionLabel } from "./name.ts";
import { NotDelivered } from "./ratking.ts";
import type { Inbox, Peeked, RatKing } from "./ratking.ts";
import { sentBy } from "./sent.ts";
import type { Received } from "./threads.ts";

export const copied = (received: Peeked["received"]) =>
  received.cc === true || (!("record" in received) && received.copy === true);

export const answerRef = (
  received: Peeked["received"]
): { readonly parent: string; readonly signer: string } | undefined => {
  if (
    "record" in received ||
    copied(received) ||
    !received.verified ||
    received.kind === "ask" ||
    received.kind === "data" ||
    Option.isNone(received.replyTo)
  ) {
    return undefined;
  }

  return { parent: received.replyTo.value, signer: received.did };
};

export const recordedAsk = Effect.fn("LocalAsks.recordedAsk")(
  function* recordedAsk(name: string, id: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const file = path.join(
      (yield* Settings).state,
      "asks",
      `${provisionLabel(name)}.json`
    );

    const asks = yield* Schema.decodeEffect(Schema.fromJsonString(AskJournal))(
      yield* fs.readFileString(file)
    );

    const matches = asks.filter((item) => item.id === id);
    const [ask] = matches;

    return matches.length === 1 ? ask : undefined;
  }
);

export interface LocalAsk extends Received {
  readonly notice?: string;
  readonly verified?: boolean;
}

type History = Pick<typeof Inbox.Service, "readPage">;

type Client = Pick<typeof RatKing.Service, "pending">;

const history = Effect.fn("LocalAsks.history")(function* history(
  inbox: History,
  since: string
) {
  const answers = new Set<string>();
  const incoming = new Map<string, LocalAsk>();
  let beforeSeq: number | undefined;
  let unreadable = 0;
  let older = false;

  while (true) {
    const page = yield* inbox.readPage({
      id: "",
      scope: "history",
      ...(beforeSeq === undefined ? { refreshAsks: true } : { beforeSeq }),
    });

    unreadable += page.unreadable.length;

    if (page.unreadable.some((item) => item.id < since)) {
      older = true;
    }

    for (const { received: item, invalidSignature, state } of page.messages) {
      if (invalidSignature === true) {
        unreadable += 1;
        continue;
      }

      if (item.id < since) {
        older = true;
        continue;
      }

      const answer = answerRef(item);

      if (answer !== undefined && state === "acked") {
        answers.add(`${answer.signer}/${answer.parent}`);
      }

      if ("record" in item || item.kind !== "ask" || item.cc) {
        continue;
      }

      incoming.set(`${item.did}/${item.id}`, {
        answered: false,
        ask: true,
        did: item.did,
        from: item.from,
        id: item.id,
        ...(item.verified ? undefined : { notice: "sender not verified" }),
        preview: item.body.replaceAll(/\s+/gu, " ").slice(0, 80),
        verified: item.verified,
      });
    }

    if (
      page.nextBeforeSeq === undefined ||
      (page.messages.length + page.unreadable.length > 0 &&
        page.messages.every((item) => item.received.id < since) &&
        page.unreadable.every((item) => item.id < since))
    ) {
      break;
    }

    if (beforeSeq !== undefined && page.nextBeforeSeq >= beforeSeq) {
      return yield* new NotDelivered({
        code: "NotAttempted",
        reason: "Mailbox cursor did not advance. Retry pending.",
      });
    }

    beforeSeq = page.nextBeforeSeq;
  }

  return { answers, incoming, older, unreadable };
});

export const localPending = Effect.fn("LocalAsks.pending")(
  function* localPending(me: Owner, inbox: History, client: Client) {
    const since = yield* cutoff;

    const { answers, incoming, older, unreadable } = yield* history(
      inbox,
      since
    );

    const settings = yield* Settings;
    const rows = yield* (yield* resolutions(settings.state, me)).read;

    for (const row of rows) {
      if (row.owner !== me.did) {
        continue;
      }

      const key = `${row.sender}/${row.id}`;
      const ask = incoming.get(key);

      if (row.state === "uncertain" && ask !== undefined) {
        incoming.set(key, {
          ...ask,
          notice: [ask.notice, "may have been answered"]
            .filter(Boolean)
            .join("; "),
        });
      } else {
        incoming.delete(key);
      }
    }

    if (incoming.size > 0) {
      for (const record of yield* sentBy(me.name)) {
        if (record.from !== me.name || record.replyTo === undefined) {
          continue;
        }

        const sender = didFor(
          settings.didTemplate,
          settings.reserved,
          record.to
        );

        const key = `${sender}/${record.replyTo}`;
        const ask = incoming.get(key);

        if (ask?.from === record.to && ask.verified === true) {
          incoming.delete(key);
        }
      }
    }

    const outbound = (yield* client.pending).filter(
      (item) =>
        item.outbound !== undefined && !answers.has(`${item.did}/${item.id}`)
    );

    const recent = outbound.filter((item) => item.id >= since);
    const omitted = outbound.length - recent.length;
    const pending: LocalAsk[] = [...incoming.values(), ...recent];
    const notices: string[] = [];

    if (omitted > 0) {
      notices.push(`${omitted} open outbound asks older than 14 days omitted.`);
    }

    if (older) {
      notices.push(
        "Older inbound asks may be outside the 14-day history shown."
      );
    }

    if (unreadable > 0) {
      notices.push(
        `${unreadable} messages could not be read or authenticated and may contain questions or answers.`
      );
    }

    if (incoming.size > 0) {
      notices.push(
        "Replies sent from Pi before this update may not be recorded. Dismiss already answered asks locally by full id."
      );
    }

    return { notices, omitted, pending, unreadable };
  }
);

export const dismissAsk = Effect.fn("LocalAsks.dismiss")(function* dismissAsk(
  me: Owner,
  inbox: History,
  client: Client,
  ids: readonly string[]
) {
  const { pending } = yield* localPending(me, inbox, client);
  const selected = [...new Set(ids)];
  const changes = [];

  for (const id of selected) {
    const matches = pending.filter(
      (item) => item.outbound === undefined && item.id === id
    );

    const [ask] = matches;

    if (ask === undefined || matches.length !== 1) {
      return yield* new NotDelivered({
        code: "NotAttempted",
        reason:
          "Use pending to choose full ids of open inbound asks to this name. Nothing dismissed.",
      });
    }

    changes.push({
      id,
      owner: me.did,
      sender: ask.did,
      state: "dismissed" as const,
    });
  }

  const store = yield* resolutions((yield* Settings).state, me);

  if (
    changes.length === 0 ||
    !(yield* store.write(changes).pipe(Effect.orElseSucceed(() => false)))
  ) {
    return yield* new NotDelivered({
      code: "NotAttempted",
      reason:
        "Could not dismiss all selected asks. Check pending and the private state directory.",
    });
  }

  return { dismissed: selected.length === 1 ? (selected[0] ?? "") : selected };
});

export const dismissHelp =
  "Dismiss one or more open asks locally by full id. The asker isn't told. If they're waiting, reply instead.";
