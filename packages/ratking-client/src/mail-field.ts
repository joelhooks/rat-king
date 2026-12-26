import { SUMMARY_MAX } from "@rat-king/mailbox-client/payload";

import { clampSummary, normalizeSummary } from "./summary.ts";

export const formatMailField = (value: string) => {
  const plain = normalizeSummary(
    value.replaceAll(/\p{Bidi_Control}/gu, "").replaceAll(/\p{Cc}/gu, " ")
  );

  return JSON.stringify(clampSummary(plain, SUMMARY_MAX)?.summary ?? plain);
};
