import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Directory } from "@rat-king/ratking-client/directory";
import { secretName } from "@rat-king/ratking-client/name";
import type { EnrollmentValue } from "@rat-king/ratking-client/t3-enrollment";
import {
  Arbitrary,
  ConfigProvider,
  Console,
  Effect,
  FileSystem,
  Schema,
} from "effect";
import { expect } from "vitest";

import { harness } from "../../../packages/pi-ratking/test/harness.ts";
import { runRatking } from "../src/main.ts";
import { Wiring } from "../src/session.ts";
import { Cwd, signsAs } from "../src/t3.ts";
import { captured, fakeMailbox, mail, people, seeded } from "./fixture.ts";

const Hex = Schema.String.check(Schema.isPattern(/^[0-9a-f]{8}$/u));

const Tail = Schema.String.check(
  Schema.isPattern(/^-[0-9a-f]{4}-[0-9a-f]{12}$/u)
);

const Slug = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9]{0,10}$/u));

const Document = Schema.fromJsonString(
  Schema.Struct({
    error: Schema.optionalKey(
      Schema.Struct({ tag: Schema.String, why: Schema.String })
    ),
    key: Schema.optionalKey(Schema.Struct({ held: Schema.Boolean })),
    name: Schema.optionalKey(Schema.String),
    ok: Schema.Boolean,
  })
);

const exitCode = Effect.sync(() => {
  const { exitCode: code } = process;
  process.exitCode = undefined;

  return code;
});

const seats = (home: string) => `${home}/.local/state/rats-nest/t3-seats`;

const checkout = Effect.fn("Test.checkout")(function* checkout(slug: string) {
  const fs = yield* FileSystem.FileSystem;
  const root = `${yield* fs.makeTempDirectoryScoped()}/${slug}`;

  yield* fs.makeDirectory(`${root}/.git`, { recursive: true });

  return root;
});

const writeSeat = Effect.fn("Test.writeSeat")(function* writeSeat(
  folder: string,
  thread: string,
  record: EnrollmentValue
) {
  const fs = yield* FileSystem.FileSystem;

  yield* fs.makeDirectory(folder, { mode: 0o700, recursive: true });
  yield* fs.chmod(folder, 0o700);
  yield* fs.writeFileString(
    `${folder}/${thread}.json`,
    JSON.stringify(record),
    {
      mode: 0o600,
    }
  );
});

const invoke = (
  wiring: ReturnType<typeof harness>,
  env: Record<string, string>,
  cwd: string,
  args: readonly string[]
) => {
  const output = captured();

  return runRatking(args).pipe(
    Effect.provideService(Console.Console, output.console),
    Effect.provideService(Wiring, wiring),
    Effect.provideService(Cwd, cwd),
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
    Effect.as(output)
  );
};

const GuardMode = Schema.Literals(["none", "as-own", "as-desk", "env-desk"]);

it.effect.prop(
  "in a T3 thread ratking signs as the thread's own minted name and refuses --as or RATKING_NAME for a desk without touching its key",
  [
    Arbitrary.schema(Hex),
    Arbitrary.schema(Tail),
    Arbitrary.schema(Slug),
    Arbitrary.schema(GuardMode),
  ],
  ([hex, tail, slug, mode]) =>
    Effect.gen(function* guard() {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const root = yield* checkout(slug);
      const thread = `mcp:${hex}${tail}`;
      const own = `${slug}/t3-${hex}`;
      const desk = `${slug}/desk`;
      const secrets = new Map<string, string>();

      const wiring = harness(
        yield* fs.makeTempDirectoryScoped(),
        fakeMailbox([]).http,
        [],
        { secrets }
      );

      const flags = {
        "as-desk": ["--as", desk],
        "as-own": ["--as", own],
        "env-desk": [],
        none: [],
      }[mode];

      const base = { HOME: home, T3CODE_THREAD_ID: thread };

      const env = mode === "env-desk" ? { ...base, RATKING_NAME: desk } : base;

      const out = yield* invoke(wiring, env, root, [
        "whoami",
        "--json",
        ...flags,
      ]);

      const document = yield* Schema.decodeEffect(Document)(
        out.stdout.join("\n")
      );

      const code = yield* exitCode;

      if (mode === "none" || mode === "as-own") {
        expect(document).toMatchObject({
          key: { held: true },
          name: own,
          ok: true,
        });
        expect([...secrets.keys()]).toEqual([secretName(own)]);

        return;
      }

      expect(code).toBe(2);
      expect(document.error?.why).toBe(signsAs(thread, own));
      expect(secrets.size).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 16 }, timeout: 60_000 }
);

it.effect.prop(
  "every ratking call in a T3 thread prints its unread count and the hold command on stderr",
  [
    Arbitrary.schema(Hex),
    Arbitrary.schema(Tail),
    Arbitrary.schema(Slug),
    Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 4, minimum: 0 }))
    ),
  ],
  ([hex, tail, slug, count]) =>
    Effect.gen(function* pending() {
      const fs = yield* FileSystem.FileSystem;
      const who = yield* people;
      const home = yield* fs.makeTempDirectoryScoped();
      const root = yield* checkout(slug);
      const own = `${slug}/t3-${hex}`;
      const tester = seeded(who).values().next().value ?? "";
      const secrets = new Map([[secretName(own), tester]]);

      const mails = yield* Effect.forEach(
        Array.from({ length: count }, (_, index) => index + 1),
        (seq) => mail(who, seq, "accepted", { body: `held ${seq}` })
      );

      const wiring = harness(
        yield* fs.makeTempDirectoryScoped(),
        fakeMailbox(mails).http,
        [],
        { secrets }
      );

      yield* Directory.use((directory) =>
        directory.record("peer", who.peerDocument)
      ).pipe(Effect.provide(wiring));

      const out = yield* invoke(
        wiring,
        { HOME: home, T3CODE_THREAD_ID: `${hex}${tail}` },
        root,
        ["inbox"]
      );

      yield* exitCode;

      expect(out.stderr).toEqual([
        `🐀 T3 ${own} · ${count} unread held for this thread · read with: ratking inbox --hold`,
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 10 }, timeout: 60_000 }
);

const Standing = Schema.Literals(["gone", "never", "active"]);

it.effect.prop(
  "a send to a T3 thread name that is gone or never enrolled is refused as T3Undeliverable, naming the desk; a live one sends",
  [
    Arbitrary.schema(Hex),
    Arbitrary.schema(Tail),
    Arbitrary.schema(Slug),
    Arbitrary.schema(Standing),
  ],
  ([hex, tail, slug, standing]) =>
    Effect.gen(function* refusal() {
      const fs = yield* FileSystem.FileSystem;
      const who = yield* people;
      const home = yield* fs.makeTempDirectoryScoped();
      const thread = `mcp:${hex}${tail}`;
      const target = `${slug}/t3-${hex}`;
      const desk = `${slug}/live-desk`;
      const mailbox = fakeMailbox([]);

      const record: EnrollmentValue = {
        desk,
        enrolledAt: "2026-11-30T00:00:00.000Z",
        lane: "t3",
        name: target,
        project: slug,
        row: `t3-${hex}`,
      };

      if (standing === "gone") {
        yield* writeSeat(`${seats(home)}/retired`, thread, record);
      }

      if (standing === "active") {
        yield* writeSeat(seats(home), thread, record);
      }

      const wiring = harness(
        yield* fs.makeTempDirectoryScoped(),
        mailbox.http,
        [],
        { secrets: seeded(who) }
      );

      if (standing === "active") {
        yield* Directory.use((directory) =>
          directory.record(target, who.peerDocument)
        ).pipe(Effect.provide(wiring));
      }

      const out = yield* invoke(wiring, { HOME: home }, home, [
        "send",
        "--as",
        "tester",
        "--to",
        target,
        "--body",
        "hello",
        "--json",
      ]);

      yield* exitCode;

      const document = yield* Schema.decodeEffect(Document)(
        out.stdout.join("\n")
      );

      if (standing === "active") {
        expect(document.ok).toBe(true);
        expect(mailbox.sends).toHaveLength(1);

        return;
      }

      expect(document.error?.tag).toBe("T3Undeliverable");
      expect(document.error?.why.startsWith(target)).toBe(true);
      expect(out.stderr.join("\n")).toContain(`T3Undeliverable: ${target}`);
      expect(document.error?.why).toContain(
        standing === "gone" ? `its desk is ${desk}` : "never had"
      );
      expect(mailbox.sends).toHaveLength(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 12 }, timeout: 60_000 }
);
