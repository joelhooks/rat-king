import type * as Defs from "@rat-king/lexicon/defs";
import { Clock, Effect, FileSystem, Option, Schema } from "effect";

import { writePrivateJson } from "./directory.ts";
import type { Inbound, InboundRecord } from "./payload.ts";
import { mailKey } from "./shared-id.ts";
import { waitingList } from "./waiting-list.ts";
import type { WaitingList } from "./waiting-list.ts";

type Event = Defs.MessageEventValue;

const Reference = Schema.Struct({
  did: Schema.String,
  id: Schema.String,
  receipt: Schema.Int,
  seq: Schema.Int,
});

const Recovery = Schema.fromJsonString(
  Schema.Struct({
    members: Schema.NullOr(
      Schema.Array(
        Schema.Struct({ ...Reference.fields, printed: Schema.Boolean })
      )
    ),
    recipient: Schema.String,
    through: Schema.Int,
  })
);

const reference = ({ receipt, seq }: Event) => ({
  did: receipt.message.senderDid,
  id: receipt.message.messageId,
  receipt: receipt.seq,
  seq,
});

const admission = (ref: typeof Reference.Type) =>
  JSON.stringify([ref.did, ref.id, ref.seq, ref.receipt]);

const entry = (event: Event, item: Inbound | InboundRecord) => {
  const ref = reference(event);

  const summary =
    "summary" in item ? Option.getOrUndefined(item.summary) : undefined;

  const value = {
    ask: "kind" in item && item.kind === "ask",
    cc: item.cc === true,
    did: ref.did,
    from: item.verified ? item.from : ref.did,
    id: ref.id,
    quiet: !("kind" in item) || item.quiet === true,
    woke: event.receipt.woke === true,
  };

  if (summary !== undefined) {
    Object.assign(value, { summary });
  }

  if (event.receipt.wakeReason !== undefined) {
    Object.assign(value, { wakeReason: event.receipt.wakeReason });
  }

  return value;
};

const matches = (
  saved: Option.Option<typeof Recovery.Type>,
  recipient: string,
  head: number
): saved is Option.Some<typeof Recovery.Type> =>
  Option.isSome(saved) &&
  saved.value.recipient === recipient &&
  saved.value.through <= head &&
  saved.value.through > 0;

interface Snapshot {
  readonly events: readonly Event[];
  readonly listed: ReadonlySet<number>;
}

const evidence = (
  events: readonly Event[],
  shown: ReadonlySet<string>,
  previous: ReadonlyMap<string, boolean> | null,
  listed: ReadonlySet<number>
) => {
  const exceptions: number[] = [];
  const members = [];

  for (const event of events) {
    const ref = reference(event);
    const was = previous?.get(admission(ref));
    const named = shown.has(mailKey(ref.did, ref.id));

    if (!named && !(was === true && listed.has(event.seq))) {
      exceptions.push(event.seq);
    }

    if (previous === null || was !== undefined) {
      members.push({ ...ref, printed: named || was === true });
    }
  }

  return { exceptions, members };
};

export const beginList = (file: string, recipient: string, through: number) =>
  writePrivateJson(file, JSON.stringify({ members: null, recipient, through }));

export const recoverList = Effect.fn("RatKing.recoverList")(
  function* recoverList<E, R>({
    file,
    boundary,
    recipient,
    head,
    fetch,
    open,
    show,
    confirm,
  }: {
    readonly file: string;
    readonly boundary: (through: number) => void;
    readonly recipient: string;
    readonly head: number;
    readonly fetch: (through: number) => Effect.Effect<Snapshot | null, E, R>;
    readonly open: (
      event: Event
    ) => Effect.Effect<Inbound | InboundRecord | null, E, R>;
    readonly show: (list: WaitingList) => Effect.Effect<boolean>;
    readonly confirm: (
      through: number,
      exceptions: readonly number[]
    ) => Effect.Effect<void, E, R>;
  }) {
    const fs = yield* FileSystem.FileSystem;

    const save = (value: typeof Recovery.Type) =>
      Schema.encodeEffect(Recovery)(value).pipe(
        Effect.flatMap((json) => writePrivateJson(file, json))
      );

    const saved = yield* fs
      .readFileString(file)
      .pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Recovery)),
        Effect.option
      );

    if (!matches(saved, recipient, head)) {
      return null;
    }

    const { through, members } = saved.value;
    boundary(through);

    const snapshot = yield* fetch(through);

    if (snapshot === null) {
      return null;
    }

    const { events, listed } = snapshot;

    const previous =
      members === null
        ? null
        : new Map(members.map((member) => [admission(member), member.printed]));

    const deferred: (ReturnType<typeof entry> & { already: boolean })[] = [];
    const list = waitingList();
    const rows: Event[] = [];
    let unopened = 0;

    for (const event of events) {
      const ref = reference(event);

      if (
        event.receipt.state === "delivered" ||
        (previous !== null && !previous.has(admission(ref)))
      ) {
        continue;
      }

      rows.push(event);

      if (
        event.receipt.delegatedTo !== undefined ||
        event.receipt.delegated !== undefined
      ) {
        continue;
      }

      const item = yield* open(event);

      if (item === null) {
        unopened += 1;
        continue;
      }

      const already =
        previous?.get(admission(ref)) === true && listed.has(event.seq);

      const next = { ...entry(event, item), already };

      if (next.ask && previous?.get(admission(ref)) === true) {
        deferred.push(next);
      } else {
        list.addNewestFirst(next);
      }
    }

    for (const next of deferred) {
      list.addNewestFirst(next);
    }

    if (rows.length === 0) {
      if (
        !events.some(
          (event) =>
            event.receipt.state === "delivered" && event.receipt.seq <= through
        )
      ) {
        yield* fs.remove(file, { force: true });
      }

      return null;
    }

    const rendered = list.render(yield* Clock.currentTimeMillis, unopened);

    if (rendered.messages.length + unopened === 0) {
      return null;
    }

    const shown = new Set(
      rendered.messages.map(({ did, id }) => mailKey(did, id))
    );

    const { exceptions, members: next } = evidence(
      events,
      shown,
      previous,
      listed
    );

    // @effect-diagnostics-next-line returnEffectInGen:off -- The reader forks display under the lease after the preparation timeout ends.
    return Effect.gen(function* displayAndConfirm() {
      if ((yield* show(rendered)) && rendered.messages.length > 0) {
        yield* save({ members: next, recipient, through });
        yield* confirm(through, exceptions);
      }
    });
  }
);
