import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Arbitrary, Clock, Effect, FileSystem, Schema } from "effect";
import { expect } from "vitest";

import {
  dataSizesService,
  dataSizesTimer,
  dataSizesUnit,
  renderDataSizesScript,
} from "../../../stacks/nest/data-sizes.ts";
import { dataSizesFile } from "../../../stacks/nest/health.ts";
import { localExec } from "../src/local-exec.ts";
import { renderUnit } from "../src/systemd.ts";

const Tree = Schema.Struct({
  celld: Schema.Array(
    Schema.Int.check(Schema.isBetween({ maximum: 4096, minimum: 0 }))
  ).check(Schema.isMaxLength(5)),
  seaweedfs: Schema.Array(
    Schema.Int.check(Schema.isBetween({ maximum: 4096, minimum: 0 }))
  ).check(Schema.isMaxLength(5)),
});

const partialDu =
  "#!/bin/sh\nprintf '4096\\t%s\\n' \"$3\"\necho 'du: cannot read directory' >&2\nexit 1\n";

const previous = '{"celld":1,"measuredAt":0,"seaweedfs":1}';

const Sizes = Schema.Struct({
  celld: Schema.Int,
  measuredAt: Schema.Finite,
  seaweedfs: Schema.Int,
});

it.live.prop(
  "the once-a-day job writes the same byte counts du reports, with the time it measured, atomically and owner-only, and keeps the previous file when du prints a total but exits with a traversal error",
  { broken: Arbitrary.schema(Schema.Boolean), tree: Arbitrary.schema(Tree) },
  ({ broken, tree }) =>
    Effect.gen(function* sizesJob() {
      const fs = yield* FileSystem.FileSystem;
      const local = yield* localExec;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const data = `${root}/data`;
      const out = `${root}/config/data-sizes.json`;
      const script = `${root}/data-sizes.py`;

      yield* fs.makeDirectory(`${root}/config`);

      for (const [name, files] of Object.entries(tree)) {
        yield* fs.makeDirectory(`${data}/${name}`, { recursive: true });

        for (const [index, bytes] of files.entries()) {
          yield* fs.writeFileString(
            `${data}/${name}/f${index}`,
            "x".repeat(bytes)
          );
        }
      }

      yield* fs.writeFileString(script, renderDataSizesScript());
      yield* fs.writeFileString(out, previous);

      const fakeBin = `${root}/bin`;

      yield* fs.makeDirectory(fakeBin);
      yield* fs.writeFileString(`${fakeBin}/du`, partialDu, { mode: 0o755 });

      const fakeDu = yield* local.exec([`${fakeBin}/du`, "-sb", "--", data]);

      expect(fakeDu.code).not.toBe(0);
      expect(fakeDu.stdout).toMatch(/^\d+\t/u);

      const before = (yield* Clock.currentTimeMillis) / 1000;

      const ran = yield* local.exec([
        "/usr/bin/env",
        `PATH=${broken ? `${fakeBin}:` : ""}${process.env.PATH ?? ""}`,
        "/usr/bin/python3",
        script,
        data,
        out,
      ]);

      const after = (yield* Clock.currentTimeMillis) / 1000;

      if (broken) {
        expect(ran.code).not.toBe(0);
        expect(yield* fs.readFileString(out)).toBe(previous);
        expect(yield* fs.readDirectory(`${root}/config`)).toEqual([
          "data-sizes.json",
        ]);

        return;
      }

      expect(ran.code).toBe(0);

      const expected = yield* local.exec([
        "du",
        "-sb",
        `${data}/celld`,
        `${data}/seaweedfs`,
      ]);

      const [celld, seaweedfs] = expected.stdout
        .trim()
        .split("\n")
        .map((line) => Number(line.split("\t")[0]));

      const written = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Sizes)
      )(yield* fs.readFileString(out));

      expect(written.celld).toBe(celld);
      expect(written.seaweedfs).toBe(seaweedfs);
      expect(written.measuredAt).toBeGreaterThanOrEqual(before - 1);
      expect(written.measuredAt).toBeLessThanOrEqual(after + 1);
      expect((yield* fs.stat(out)).mode % 0o1000).toBe(0o600);
      expect(yield* fs.readDirectory(`${root}/config`)).toEqual([
        "data-sizes.json",
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 5 } }
);

it("the sizes job runs once a day at idle CPU and I/O priority and writes the file the digest reads", () => {
  const home = "/home/example";

  const service = renderUnit(
    dataSizesUnit({
      dataRoot: "/data/example",
      home,
      output: `${home}/${dataSizesFile}`,
      ready: "ready",
      script: `${home}/.local/share/rat-king/bin/data-sizes.py`,
    })
  );

  const timer = renderUnit(dataSizesTimer(home, "ready"));

  expect(service).toContain(
    `ExecStart=/usr/bin/nice -n 19 /usr/bin/ionice -c3 /usr/bin/python3 "${home}/.local/share/rat-king/bin/data-sizes.py" "/data/example" "${home}/${dataSizesFile}"`
  );
  expect(timer).toMatch(/^OnCalendar=\*-\*-\* \d{2}:\d{2}:00 UTC$/mu);
  expect(timer).toContain(`Unit=${dataSizesService}`);
  expect(timer).not.toContain("Persistent=");
});
