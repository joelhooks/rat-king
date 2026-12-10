import { AskWitness } from "@rat-king/envelope/ask-witness";
import * as Defs from "@rat-king/lexicon/defs";
import { Schema } from "effect";

import { ChallengeSchema } from "./countersign.ts";

export const PendingAsk = Schema.Struct({
  challenge: ChallengeSchema,
  envelope: Defs.EncryptedEnvelope,
  witness: Schema.optionalKey(AskWitness),
});

export type PendingAskValue = typeof PendingAsk.Type;
