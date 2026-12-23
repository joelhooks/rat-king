import * as Option from "effect/Option";

import { clipDetail } from "./clip-detail.ts";
import { findSecret } from "./secret-guard.ts";

export const FAILURE_MAX_BYTES = 280;

export const FAILURE_WITHHELD = "text withheld, it may hold a credential";

const SCAN_MAX = 4096;

const CREDENTIALS: readonly RegExp[] = [
  /\bbearer(?:\s|%20)+(?=\S*[\d._~+/=-]|\S{16})\S{8}/iu,
  /\bauthorization\\?["']?\s*[:=]\s*\\?["']?\S/iu,
  /[?&;][\w.-]*(?:auth|credential|key|passwd|password|secret|sig|signature|token)[\w.-]*=[^\s&]/iu,
  /:\/\/[^\s/?#]*@/u,
  /:\/\/[^\s/?#:]*:(?!\d+(?:[/?#\s]|$))\S*@/u,
  /(?<![A-Za-z\d])(?:gsk_|xai-|hf_|sk-|npm_|glpat-|nvapi-|pplx-|r8_|ya29\.|AQ\.)(?=[\w-]*\d|[\w-]{20})[\w-]{8}/u,
  /\bbasic\s+(?=\S*[\d+/=])[\w+/=-]{12}/iu,
  /\b(?:set-)?cookie\\?["']?\s*[:=]\s*\\?["']?\S/iu,
  /(?<![A-Za-z\d])eyJ[\w-]+\.[\w-]/u,
  /\b(?:key|token|credentials?)\s+(?:provided|supplied|given|used|received)\s*[:=]\s*["'`]?(?!\S*\*{3})[^\s"'`]{8}/iu,
  /passw(?:or)?d\\?["']?\s*[:=]\s*\\?["']?[^\s"']{6}/iu,
  /(?<![A-Za-z\d])AIza[\w-]{8}/u,
  /(?:api[\s_-]?key|access[_-]?key|secret|signature|token)\\?["']?\s*[:=]\s*\\?["']?(?=[^\s"']*\d)[^\s"']{6}/iu,
];

export interface FailureInput {
  readonly label: string;
  readonly line: string;
  readonly raw: string;
}

export const failureDetail = ({ label, line, raw }: FailureInput): string => {
  const detail = clipDetail(`${label}: ${line}`, FAILURE_MAX_BYTES);
  const near = line.slice(0, SCAN_MAX);

  return CREDENTIALS.some((credential) => credential.test(near)) ||
    Option.isSome(findSecret({ body: raw, record: { detail }, summary: line }))
    ? `${label}: ${FAILURE_WITHHELD}`
    : detail;
};
