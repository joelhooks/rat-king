import { it } from "@effect/vitest";
import { Schema } from "effect";
import { expect } from "vitest";

import {
  foldMessages,
  Labeled,
  MessageDeleted,
  MessageEdited,
  MessagePosted,
  Reacted,
} from "../src/channel.ts";
import {
  ChannelId,
  ClaimDigest,
  Did,
  Epoch,
  MessageId,
  taskIdFor,
  TaskId,
  Text,
  ThreadKey,
} from "../src/records.ts";
import { LeaseMillis } from "../src/task.ts";

const n = Schema.Int.check(Schema.isBetween({ maximum: 30_000, minimum: 1 }));

const alphabet = Schema.String.check(Schema.isPattern(/^[a-z]{1,12}$/u));

const actor = (id: number) => Did.make(`did:web:actor-${id}.example.invalid`);

const target = (id: number) => ({
  message: MessageId.make(`message-${id}`),
  thread: MessageId.make(`thread-${id}`),
});

const posted = (id: number) =>
  new MessagePosted({
    ...target(id),
    author: actor(id),
    body: `original ${id}`,
    createdAt: id,
  });

const initial = (id: number) => foldMessages([], posted(id));

it.prop(
  "an edit changes the targeted body but preserves the sender, thread, and creation time",
  [n],
  ([i]) => {
    const [previous] = initial(i);

    const edited = foldMessages(
      initial(i),
      new MessageEdited({ ...target(i), body: `edited ${i}` })
    );

    expect(edited).toEqual([{ ...previous, body: `edited ${i}` }]);
  }
);

it.prop(
  "an edit cannot move a message to the thread claimed by the event",
  [n],
  ([i]) => {
    const result = foldMessages(
      initial(i),
      new MessageEdited({
        ...target(i),
        body: "edited",
        thread: target(i + 1).thread,
      })
    );

    expect(result[0]?.thread).toBe(target(i).thread);
  }
);

it.prop(
  "message deletion leaves a thread tombstone and removes associated marks",
  [n, alphabet],
  ([i, value]) => {
    const change = { ...target(i), active: true, actor: actor(i), value };

    const marked = foldMessages(
      foldMessages(initial(i), new Reacted(change)),
      new Labeled(change)
    );

    const projected = foldMessages(marked, new MessageDeleted(target(i)));
    expect(projected).toMatchObject([
      { ...target(i), body: null, labels: [], reactions: [] },
    ]);
  }
);

it.prop(
  "replaying one reaction does not increment its multiplicity",
  [n, alphabet],
  ([i, value]) => {
    const change = new Reacted({
      ...target(i),
      active: true,
      actor: actor(i),
      value,
    });

    const once = foldMessages(initial(i), change);
    expect(foldMessages(once, change)).toEqual(once);
    expect(once[0]?.reactions).toEqual([{ actor: actor(i), value }]);
  }
);

it.prop(
  "removing a mark leaves the same mark from a different actor",
  [n, alphabet],
  ([i, value]) => {
    const change = { ...target(i), active: true, actor: actor(i), value };
    const first = foldMessages(initial(i), new Labeled(change));

    const both = foldMessages(
      first,
      new Labeled({ ...change, actor: actor(i + 1) })
    );

    const removed = foldMessages(
      both,
      new Labeled({ ...change, active: false })
    );

    expect(removed[0]?.labels).toEqual([{ actor: actor(i + 1), value }]);
  }
);

it.prop(
  "deleting one message does not change a neighboring message",
  [n],
  ([i]) => {
    const messages = foldMessages(initial(i), posted(i + 1));
    const after = foldMessages(messages, new MessageDeleted(target(i)));
    expect(after[1]).toEqual(messages[1]);
    expect(after[0]?.body).toBeNull();
  }
);

it.prop(
  "task IDs preserve both thread and channel rather than aliasing equal thread keys",
  [n],
  ([i]) => {
    const { thread } = target(i);
    const a = taskIdFor(ChannelId.make(`channel-${i}`), thread);
    const b = taskIdFor(ChannelId.make(`channel-${i + 1}`), thread);
    expect(a).not.toBe(b);
    expect(Schema.is(TaskId)(a)).toBe(true);
  }
);

it.prop(
  "thread keys admit exactly one channel/message separator",
  [alphabet, alphabet],
  ([channel, message]) => {
    expect(Schema.is(ThreadKey)(`${channel}/${message}`)).toBe(true);
    expect(Schema.is(ThreadKey)(`${channel}/other/${message}`)).toBe(false);
  }
);

it.prop(
  "a standalone record ID can use dots internally, but cannot start with punctuation",
  [alphabet, Schema.Literals([".", "-", "~", "_"])],
  ([value, punctuation]) => {
    expect(Schema.is(MessageId)(`${value}${punctuation}other`)).toBe(true);
    expect(Schema.is(MessageId)(`${punctuation}${value}`)).toBe(false);
  }
);

it.prop(
  "an otherwise DID-shaped author cannot end in an empty method-specific segment",
  [n],
  ([i]) => {
    expect(Schema.is(Did)(actor(i))).toBe(true);
    expect(Schema.is(Did)(`${actor(i)}:`)).toBe(false);
  }
);

it.prop(
  "board claim digests require lowercase canonical hex",
  [Schema.Int.check(Schema.isBetween({ maximum: 63, minimum: 0 }))],
  ([i]) => {
    expect(
      Schema.is(ClaimDigest)(`${"a".repeat(i)}A${"a".repeat(63 - i)}`)
    ).toBe(false);
  }
);

it.prop(
  "the claim epoch fence rejects negative and fractional values",
  [n],
  ([i]) => {
    expect(Schema.is(Epoch)(-i)).toBe(false);
    expect(Schema.is(Epoch)(i + 0.5)).toBe(false);
  }
);

it.prop(
  "lease duration bounds are inclusive and reject grants beyond an hour",
  [n],
  ([i]) => {
    expect(Schema.is(LeaseMillis)(30_000)).toBe(true);
    expect(Schema.is(LeaseMillis)(3_600_000)).toBe(true);
    expect(Schema.is(LeaseMillis)(30_000 - i)).toBe(false);
    expect(Schema.is(LeaseMillis)(3_600_000 + i)).toBe(false);
  }
);

it.prop(
  "the board refuses bodies beyond its text budget",
  [Schema.Literals(["a", "é", "x"])],
  ([char]) => {
    expect(Schema.is(Text)(char.repeat(16_384))).toBe(true);
    expect(Schema.is(Text)(char.repeat(16_385))).toBe(false);
  }
);
