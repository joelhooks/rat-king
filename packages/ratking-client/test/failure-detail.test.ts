import { it } from "@effect/vitest";
import {
  FAILURE_WITHHELD,
  failureDetail,
} from "@rat-king/ratking-client/failure-detail";
import { Schema } from "effect";
import { expect } from "vitest";

const Value = Schema.String.check(
  Schema.isPattern(/^[A-Za-z]{7}\d[A-Za-z\d]{8,24}$/u)
);

const Carrier = Schema.Literals([
  "Authorization: ",
  "Authorization: Bearer ",
  '{"authorization":"Basic ',
  "invalid bearer ",
  "GET https://api.invalid/v1/models?key=",
  "GET https://api.invalid/v1/models?alt=sse&session-token=",
  "connect postgres://user:p/",
  "connect https://",
  "model denied for gsk_",
  "model denied for xai-",
  "model denied for hf_",
  "model denied for sk-",
  "model denied for AIza",
  '{"x-api-key":"',
  "password=",
  "Incorrect API key provided: ",
  "invalid token supplied: '",
  "jwt eyJhbGciOiJub25lIn0.",
  "Cookie: sid=",
  '{"set-cookie":"sid=',
  "sent Basic ",
  "header Bearer%20",
  "AWS4-HMAC-SHA256 Signature=",
  "model denied for ya29.",
  "model denied for AQ.",
  "model denied for npm_",
  "model denied for glpat-",
  "model denied for nvapi-",
  "model denied for pplx-",
  "model denied for r8_",
]);

const Letters = Schema.String.check(Schema.isPattern(/^[A-Za-z]{20,30}$/u));

const LettersCarrier = Schema.Literals([
  "Incorrect API key provided: ",
  "Incorrect API key provided: sk-",
  "password: ",
]);

const isUrl = (carrier: string) => /(?:p\/|https:\/\/)$/u.test(carrier);

const detail = (line: string) =>
  failureDetail({ label: "error", line, raw: line });

it.prop(
  "error text that carries a header, URL or provider key is withheld whole, wherever it sits near the shown text",
  [
    Carrier,
    Value,
    Schema.Int.check(Schema.isBetween({ maximum: 400, minimum: 0 })),
  ],
  ([carrier, value, padding]) => {
    const line = `${"x ".repeat(padding)}${carrier}${value}${isUrl(carrier) ? "@host.invalid" : ""} refused`;

    expect(detail(line)).toBe(`error: ${FAILURE_WITHHELD}`);
  },
  { arbitrary: { runs: 600 }, timeout: 30_000 }
);

it.prop(
  "a key or password with no digit in it is withheld after its label or prefix",
  [LettersCarrier, Letters],
  ([carrier, value]) => {
    expect(detail(`${carrier}${value} refused`)).toBe(
      `error: ${FAILURE_WITHHELD}`
    );
  },
  { arbitrary: { runs: 30 } }
);

it.prop(
  "ordinary provider errors keep their text",
  [
    Schema.Literals([
      "Request blocked.",
      "401 invalid x-api-key",
      "Bearer token expired",
      "Incorrect API key provided: sk-proj-********",
      "Incorrect API key provided: abcd****************wxyz.",
      "No API key provided. Set one with /login.",
      "Basic authentication is not supported",
      "cookies are disabled",
      "prompt is too long: 200001 tokens > 200000 maximum",
      "fetch http://proxy.invalid:8080/v1/messages?beta=true failed",
      "429 rate limited (request_id: req_011CTabc12345678901)",
      "max_tokens: 8192 exceeds the limit",
    ]),
  ],
  ([line]) => {
    expect(detail(line)).toBe(`error: ${line}`);
  }
);
