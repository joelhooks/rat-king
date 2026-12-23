import * as Option from "effect/Option";

import { clipDetail } from "./clip-detail.ts";
import { findSecret } from "./secret-guard.ts";

export const FAILURE_MAX_BYTES = 280;

export const FAILURE_WITHHELD = "text withheld, it may hold a credential";

export interface FailureInput {
  readonly label: string;
  readonly line: string;
  readonly raw: string;
}

export const failureDetail = ({ label, line, raw }: FailureInput): string => {
  const detail = clipDetail(`${label}: ${line}`, FAILURE_MAX_BYTES);

  return Option.isSome(findSecret({ body: raw, record: { detail } }))
    ? `${label}: ${FAILURE_WITHHELD}`
    : detail;
};
