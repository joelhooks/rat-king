import { QuarantineRecord } from "@rat-king/ratking-client/quarantine";
import { Effect, FileSystem, Option, Path, Schema } from "effect";

export const records = Effect.fn("Test.records")(function* records(
  state: string,
  label?: string
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = path.join(state, "quarantine", label ?? "tester");

  const files = yield* fs
    .readDirectory(dir)
    .pipe(Effect.orElseSucceed((): string[] => []));

  const found = yield* Effect.forEach(
    files.filter((file) => !file.startsWith(".")),
    (file) =>
      fs.readFileString(path.join(dir, file)).pipe(
        Effect.option,
        Effect.flatMap((json) =>
          Schema.decodeUnknownEffect(
            Schema.Array(Schema.fromJsonString(QuarantineRecord))
          )(Option.toArray(json))
        )
      ),
    { concurrency: 1 }
  );

  return found.flat().toSorted((left, right) => left.seq - right.seq);
});

export const passFrom = (deskDid: string, worker: string) => {
  const run = `worker:${"a".repeat(32)}`;

  return {
    desk: "desk",
    deskDid,
    pass: {
      record: {
        $type: "sh.ratking.pass",
        desk: "desk",
        deskDid,
        exp: 600,
        iat: 0,
        nonce: "invented",
        run,
        scope: ["rk.send.plain"],
        v: 1,
        worker,
      },
      signature: "A".repeat(86),
    },
    run,
    worker,
  };
};
