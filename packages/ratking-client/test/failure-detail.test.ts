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
  "Authorization: Bearer ",
  '{"authorization":"Basic ',
  "invalid bearer ",
  "GET https://api.invalid/v1/models?key=",
  "GET https://api.invalid/v1/models?alt=sse&session-token=",
  "connect postgres://user:p/",
  "connect https://",
  "Incorrect API key provided: gsk_",
  "Incorrect API key provided: xai-",
  "model denied for hf_",
  "model denied for AIza",
  '{"x-api-key":"',
  "password=",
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
  }
);

it.prop(
  "ordinary provider errors keep their text",
  [
    Schema.Literals([
      "Request blocked.",
      "401 invalid x-api-key",
      "Bearer token expired",
      "Incorrect API key provided: sk-proj-********",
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
