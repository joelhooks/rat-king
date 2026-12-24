import {
  Config,
  DateTime,
  Effect,
  FileSystem,
  Option,
  Path,
  Schema,
} from "effect";
import { SecureRandom } from "effect/crypto";

import { findSecret } from "./secret-guard.ts";

interface Fault {
  readonly _tag: string;
  readonly code?: string;
}

class UnsafeDeadLetterDirectory extends Schema.TaggedError<UnsafeDeadLetterDirectory>()(
  "UnsafeDeadLetterDirectory",
  {}
) {}

export interface FailedSend {
  readonly body: string;
  readonly cc: readonly string[];
  readonly ccOnPurpose: boolean;
  readonly encrypt: boolean | undefined;
  readonly kind: "message" | "record" | "ask" | "reply";
  readonly replyTo?: string;
  readonly quiet: boolean;
  readonly secretOverride: boolean;
  readonly summary: string | undefined;
  readonly thread: string;
  readonly to: string;
}

const save = Effect.fn("RatkingCli.t3DeadLetter")(function* save(
  send: FailedSend,
  fault: Fault | "Interrupted"
) {
  const fs = yield* FileSystem.FileSystem;

  const path = yield* Path.Path;

  const home = yield* Config.String("HOME");

  const folder = path.join(home, ".local/state/rats-nest/t3-dead-letters");

  yield* fs.makeDirectory(folder, { mode: 0o700, recursive: true });

  const info = yield* fs.lstat(folder);

  if (info.type !== "Directory" || info.mode % 0o100 !== 0) {
    return yield* new UnsafeDeadLetterDirectory();
  }

  const id = yield* SecureRandom.SecureRandom.use((random) =>
    random.uuidV4()
  ).pipe(Effect.provide(SecureRandom.layerWebCrypto));

  const temporary = path.join(folder, `.${id}.tmp`);

  const file = path.join(folder, `${id}.json`);

  const redact =
    send.secretOverride ||
    Option.isSome(
      findSecret({
        body: send.body,
        summary: [
          send.summary,
          send.to,
          ...send.cc,
          send.thread,
          send.replyTo,
        ].join(" "),
      })
    );

  const saved = JSON.stringify({
    disposition: "review-only",
    failedAt: DateTime.formatIso(yield* DateTime.now),
    failure: fault === "Interrupted" ? fault : (fault.code ?? fault._tag),
    id,
    ...(redact ? { redacted: true } : { send }),
  });

  yield* Effect.acquireUseRelease(
    fs.writeFileString(temporary, saved, { flag: "wx", mode: 0o600 }),
    () => fs.link(temporary, file),
    () => fs.remove(temporary).pipe(Effect.ignore)
  );

  return { file, redact };
});

export const deadLetter = (send: FailedSend, fault: Fault | "Interrupted") => {
  if (fault !== "Interrupted" && fault.code === "ReplyRecipientMismatch") {
    return Effect.succeed(
      "Leave out to: or correct it and try the reply again. Nothing was sent."
    );
  }

  return save(send, fault).pipe(
    Effect.match({
      onFailure: () =>
        "The dead letter could not be saved. Keep the original message and ask the owning desk to check delivery before sending again.",
      onSuccess: ({ file, redact }) =>
        `${redact ? "Saved a redacted failure receipt" : "Saved the message for desk review"} at ${file}. Do not replay it; ask the owning desk to reconcile delivery first.`,
    })
  );
};
