import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, FileSystem, Schema } from "effect";
import { expect } from "vitest";

import {
  readAlarmJournal,
  saveAlarmJournal,
} from "../../../stacks/nest/alarm-journal.ts";
import { emptyJournal } from "../../../stacks/nest/alarm.ts";

const state = (n: number) => ({
  ...emptyJournal,
  instanceRecipients: [`fixture-${n}`],
});

const fixture = Effect.gen(function* journalFixture() {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());

  return { directory, file: `${directory}/alarms.jsonl`, fs };
});

const unreadable =
  "Invalid alarm journal; refused to forget prior notifications";

it.effect.prop(
  "a journal reader never falls back to an older valid row after a malformed final row",
  [Schema.Int],
  ([n]) =>
    Effect.gen(function* brokenTail() {
      const { directory, file, fs } = yield* fixture;
      yield* fs.writeFileString(
        file,
        `${JSON.stringify(state(n))}\n{"fixture":${n}\n`,
        { mode: 0o600 }
      );
      expect(
        yield* readAlarmJournal(directory).pipe(Effect.flip)
      ).toMatchObject({ reason: unreadable });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect.prop(
  "unparseable UTF-8 is not converted to replacement characters within a valid journal row",
  [Schema.Int],
  ([n]) =>
    Effect.gen(function* badEncoding() {
      const { directory, file, fs } = yield* fixture;
      const encoded = JSON.stringify(state(n));
      const bytes = new TextEncoder().encode(encoded);
      bytes[encoded.indexOf("fixture-")] = 0xff;
      yield* fs.writeFile(file, bytes, { mode: 0o600 });
      expect(
        yield* readAlarmJournal(directory).pipe(Effect.flip)
      ).toMatchObject({ reason: unreadable });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect.prop(
  "trailing blank lines and horizontal whitespace cannot erase the journal's last row",
  [Schema.Int, Schema.Int.check(Schema.isBetween({ maximum: 12, minimum: 1 }))],
  ([n, padding]) =>
    Effect.gen(function* trailingSpace() {
      const { directory, file, fs } = yield* fixture;
      yield* fs.writeFileString(
        file,
        `${JSON.stringify(state(n))}${"\r\n\t ".repeat(padding)}`,
        { mode: 0o600 }
      );
      expect(yield* readAlarmJournal(directory)).toEqual(state(n));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect.prop(
  "a final valid row does not depend on history being parseable",
  [Schema.Int],
  ([n]) =>
    Effect.gen(function* discardedHistory() {
      const { directory, file, fs } = yield* fixture;
      yield* fs.writeFileString(
        file,
        `retired journal format ${n}\n${JSON.stringify(state(n))}\n`,
        { mode: 0o600 }
      );
      expect(yield* readAlarmJournal(directory)).toEqual(state(n));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect.prop(
  "a non-private journal is neither read nor changed",
  [Schema.Int, Schema.Literals([0o640, 0o604, 0o660])],
  ([n, mode]) =>
    Effect.gen(function* permissions() {
      const { directory, file, fs } = yield* fixture;
      const contents = `${JSON.stringify(state(n))}\n`;
      yield* fs.writeFileString(file, contents, { mode: 0o600 });
      yield* fs.chmod(file, mode);
      expect(yield* readAlarmJournal(directory).pipe(Effect.isFailure)).toBe(
        true
      );
      expect(
        yield* saveAlarmJournal(directory, emptyJournal).pipe(Effect.isFailure)
      ).toBe(true);
      expect(yield* fs.readFileString(file)).toBe(contents);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect.prop(
  "a private journal target does not make a symbolic journal path trustworthy",
  [Schema.Int],
  ([n]) =>
    Effect.gen(function* journalLinks() {
      const { directory, file, fs } = yield* fixture;
      const target = `${directory}/other`;
      yield* fs.writeFileString(target, `${JSON.stringify(state(n))}\n`, {
        mode: 0o600,
      });
      yield* fs.symlink(target, file);
      expect(yield* readAlarmJournal(directory).pipe(Effect.isFailure)).toBe(
        true
      );
      expect(
        yield* saveAlarmJournal(directory, emptyJournal).pipe(Effect.isFailure)
      ).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);
