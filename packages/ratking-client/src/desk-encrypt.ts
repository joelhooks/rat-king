import { Effect, Schema } from "effect";

export class DeskRecordNeedsEncrypt extends Schema.TaggedError<DeskRecordNeedsEncrypt>()(
  "DeskRecordNeedsEncrypt",
  { type: Schema.String }
) {}

export const deskRecordNeedsEncryptReason = (error: DeskRecordNeedsEncrypt) =>
  `${error.type} must travel encrypted: desk cards hold Joel's decisions; plaintext is readable by every observer. Pass encrypt: true (--encrypt on the command line).`;

export const deskRecordNeedsEncryptText = (error: DeskRecordNeedsEncrypt) =>
  `NOT SENT: DeskRecordNeedsEncrypt. ${deskRecordNeedsEncryptReason(error)}`;

const deskPrefix = "sh.mschf.ratking.desk.";

export const deskRecordSummary = (type: string) =>
  `desk ${type.slice(deskPrefix.length)}`;

export const requireDeskEncryption = Effect.fn("RatKing.requireDeskEncryption")(
  function* requireDeskEncryption(type: string, encrypt: boolean | undefined) {
    if (type.startsWith(deskPrefix) && encrypt !== true) {
      return yield* new DeskRecordNeedsEncrypt({ type });
    }

    return yield* Effect.void;
  }
);
