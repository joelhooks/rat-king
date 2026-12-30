import * as Schema from "effect/Schema";

interface Leg {
  readonly encrypted?: boolean | undefined;
  readonly sealed?: boolean | undefined;
}

interface SealedFacts {
  readonly encrypted?: boolean | undefined;
  readonly relay?: Leg | undefined;
  readonly sentBy?: string | undefined;
  readonly threadRouter?: Leg | undefined;
  readonly verified?: boolean | undefined;
}

const legSealed = (leg: Leg | undefined) =>
  leg?.encrypted !== false && leg?.sealed !== false;

export const isSealed = (letter: SealedFacts) =>
  letter.verified === true &&
  letter.encrypted === true &&
  letter.sentBy === undefined &&
  legSealed(letter.relay) &&
  legSealed(letter.threadRouter);

export const sealedText = (letter: SealedFacts) =>
  isSealed(letter) ? " · sealed" : "";

export const legFacts = (
  original: { readonly encrypted: boolean; readonly sealed?: boolean },
  envelope?: boolean
): { readonly sealed?: false } =>
  original.encrypted && (envelope !== true || original.sealed === false)
    ? { sealed: false }
    : {};

interface LexiconRecord {
  readonly $type: string;
}

const Original = Schema.Struct({
  encrypted: Schema.Boolean,
  sealed: Schema.optionalKey(Schema.Boolean),
  verified: Schema.Boolean,
});

const Forward = Schema.Union([
  Schema.Struct({
    $type: Schema.Literal("sh.mschf.ratking.relay#message"),
    ...Original.fields,
  }),
  Schema.Struct({
    $type: Schema.Literal("sh.mschf.ratking.thread#message"),
    original: Original,
  }),
  Schema.Struct({ $type: Schema.Literal("sh.mschf.ratking.relay#outbound") }),
]);

const forwardLeg = (record: LexiconRecord): Leg | undefined => {
  if (!Schema.is(Forward)(record)) {
    return undefined;
  }

  if (record.$type === "sh.mschf.ratking.relay#outbound") {
    return { sealed: false };
  }

  const original = "original" in record ? record.original : record;

  return original.verified ? original : { sealed: false };
};

export const arrivedText = (
  envelope: boolean | undefined,
  received: SealedFacts & { readonly record?: LexiconRecord }
) =>
  sealedText({
    ...received,
    encrypted: envelope === true && received.encrypted !== false,
    relay:
      received.record === undefined
        ? received.relay
        : forwardLeg(received.record),
  });

export const sealedFacts = (sealed: boolean | undefined) => {
  if (sealed === undefined) {
    return [];
  }

  return [sealed ? "sealed" : "not sealed"];
};

export const sealedSentence = (sealed: boolean | undefined) => {
  if (sealed === undefined) {
    return "";
  }

  return sealed ? " Sealed." : " Not sealed.";
};
