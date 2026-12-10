import type * as Defs from "@rat-king/lexicon/defs";
import type { KindValue } from "@rat-king/mailbox-client/payload";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { AskAimedAtCc as AskAimedAtCcSchema } from "./cc-lint.ts";
import type { LexiconRecordValue } from "./payload.ts";
import {
  guardOutbound,
  OVERRIDE_NEEDS_ENCRYPT,
  SecretFound,
  secretRefusal,
} from "./secret-guard.ts";

export const NotDeliveredCode = Schema.Literals([
  "NotConfigured",
  "NoIdentity",
  "UnknownName",
  "Self",
  "NotAttempted",
  "Rejected",
  "Uncertain",
  "Refused",
  "Partial",
  "Retired",
  "RoleUnresolved",
  "ReaderCannotRender",
  "AskAimedAtCc",
  "SecretInMessage",
  "SecretOverrideUnsealed",
  "T3Undeliverable",
  "T3LookupUnavailable",
  "T3LookupRefused",
  "T3SeatUnreadable",
]);

export class NotDelivered extends Schema.TaggedError<NotDelivered>()(
  "NotDelivered",
  {
    addressed: Schema.optionalKey(AskAimedAtCcSchema),
    code: NotDeliveredCode,
    desk: Schema.optionalKey(Schema.String),
    reason: Schema.String,
    secret: Schema.optionalKey(SecretFound),
  }
) {}

export interface SecretGuarded {
  readonly allowSecret?: boolean | undefined;
  readonly encrypt?: boolean | undefined;
  readonly summary?: string | undefined;
}

export const RECORD_UNSCANNABLE =
  "The record does not convert to JSON, so it cannot be checked for credentials; nothing was sent";

export const recordJson = (record: LexiconRecordValue) =>
  Effect.try({
    catch: () =>
      new NotDelivered({ code: "NotAttempted", reason: RECORD_UNSCANNABLE }),
    try: () => JSON.stringify(record),
  }).pipe(
    Effect.flatMap((text) =>
      Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(
        text ?? ""
      ).pipe(
        Effect.mapError(
          () =>
            new NotDelivered({
              code: "NotAttempted",
              reason: RECORD_UNSCANNABLE,
            })
        )
      )
    )
  );

export const guardSecret = Effect.fn("RatKing.guardSecret")(
  function* guardSecret(
    action: "ask" | "reply" | "send",
    to: string,
    body: string | LexiconRecordValue,
    options: SecretGuarded | undefined
  ) {
    const text = Option.liftPredicate(body, Schema.is(Schema.String));

    const outcome = guardOutbound({
      allowSecret: options?.allowSecret,
      body: Option.getOrUndefined(text),
      encrypt: options?.encrypt,
      record: Schema.is(Schema.String)(body)
        ? undefined
        : yield* recordJson(body),
      summary: options?.summary,
    });

    return yield* Match.value(outcome).pipe(
      Match.tag("Clean", () => Effect.void),
      Match.tag("OverrideNeedsEncrypt", () =>
        Effect.fail(
          new NotDelivered({
            code: "SecretOverrideUnsealed",
            reason: OVERRIDE_NEEDS_ENCRYPT,
          })
        )
      ),
      Match.tag("Refused", ({ found }) =>
        Effect.fail(
          new NotDelivered({
            code: "SecretInMessage",
            reason: secretRefusal(found),
            secret: found,
          })
        )
      ),
      Match.tag("Overridden", ({ found }) =>
        Effect.logWarning("Rat King secret override used").pipe(
          Effect.annotateLogs({
            action,
            attachment: found.attachment ?? "",
            field: found.field,
            kind: found.kind,
            to,
          })
        )
      ),
      Match.exhaustive
    );
  }
);

export const ADMISSION_TRIES = 10;

export const admissionBackoff = (count: number) =>
  Duration.seconds(Math.min(2 ** (count - 1), 15));

export const AdmissionBackoff = Context.Reference<
  (count: number) => Duration.Duration
>("RatKing.AdmissionBackoff", {
  defaultValue: () => admissionBackoff,
});

export interface Attached {
  readonly did: string;
  readonly name: string;
  readonly secret: string;
}

export interface Located extends Attached {
  readonly held: boolean;
}

export interface Admitted {
  readonly delegated?: Defs.DelegationReceiptValue;
  readonly id: string;
  readonly seq: number;
  readonly to: string;
  readonly did: string;
  readonly resolvedTo?: string;
}

export interface RecipientWarnings {
  readonly directoryUnchecked?: true;
  readonly droppedCc?: readonly string[];
}

export const recipientWarningLines = ({
  directoryUnchecked,
  droppedCc = [],
}: RecipientWarnings) => [
  ...(droppedCc.length > 0 ? [`CC skipped: ${droppedCc.join(", ")}`] : []),
  ...(directoryUnchecked === true
    ? [
        "Recipient directory check unavailable; continued with existing routing and keys where possible",
      ]
    : []),
];

export const WakeLevel = Schema.Literals(["wake", "quiet"]);

export type WakeLevelValue = typeof WakeLevel.Type;

export const RecipientLevel = Schema.Struct({
  level: WakeLevel,
  name: Schema.String,
});

export type RecipientLevelValue = typeof RecipientLevel.Type;

export const Recipients = Schema.Array(RecipientLevel);

export const recipientLevels = (
  to: string,
  cc: readonly string[],
  kind: KindValue,
  quiet?: boolean
): readonly RecipientLevelValue[] => [
  { level: quiet === true && kind !== "ask" ? "quiet" : "wake", name: to },
  ...cc.map((name): RecipientLevelValue => ({
    level: kind === "ask" ? "wake" : "quiet",
    name,
  })),
];

export interface Delivered extends Admitted, RecipientWarnings {
  readonly hint?: string;
  readonly presence?: string;
  readonly recipients?: readonly RecipientLevelValue[];
}

export type { AskAimedAtCc } from "./cc-lint.ts";
