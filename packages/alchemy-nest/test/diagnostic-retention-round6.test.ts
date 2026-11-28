import { it } from "@effect/vitest";
import { Schema } from "effect";
import { expect } from "vitest";

import { scrubTail } from "../../../stacks/nest/restore-drill-diagnostics.ts";

const nonce = Schema.Int.check(Schema.isBetween({ maximum: 9999, minimum: 1 }));

it.prop(
  "ordinary diagnostics do not retain endpoint context",
  [nonce],
  ([n]) => {
    expect(
      scrubTail(`connection reset https://node-${n}.example.invalid GET`, null)
    ).toBe("[diagnostic: connection reset]");
  }
);

it.prop(
  "a line with secret-bearing fields suppresses all timeout addresses and bucket names",
  [
    nonce,
    Schema.Literals([
      "body",
      "payload",
      "envelope",
      "secret",
      "token",
      "authorization",
      "password",
    ]),
  ],
  ([n, field]) => {
    const result = scrubTail(
      `Timeout ${field}=fixture https://node-${n}.example.invalid bucket=bucket-${n} GetObject`,
      null
    );

    expect(result).toContain('"endpoints":[],');
    expect(result).toContain('"buckets":[],');
    expect(result).toContain('"operations":["GetObject"]');
  }
);

it.prop(
  "opaque long hostname labels are not retained as timeout endpoints",
  [Schema.Int.check(Schema.isBetween({ maximum: 63, minimum: 33 }))],
  ([length]) => {
    const host = `${"a".repeat(length)}.example.invalid`;
    expect(scrubTail(`Timeout https://${host}/`, null)).toContain(
      '"endpoints":[]'
    );
  }
);

it.prop(
  "the authority of an S3 URI also identifies the bucket",
  [nonce],
  ([n]) => {
    const bucket = `fixture-${n}`;
    const result = scrubTail(`Timeout s3://${bucket}/hidden-object`, null);
    expect(result).toContain(`"buckets":["${bucket}"]`);
    expect(result).toContain(`"endpoints":["s3://${bucket}"]`);
    expect(result).not.toContain("hidden-object");
  }
);

it.prop(
  "unparseable timeout authorities become a fixed placeholder",
  [nonce],
  ([n]) => {
    expect(
      scrubTail(`Timeout https://node-${n}.example.invalid:99999/`, null)
    ).toContain('"endpoints":["[invalid endpoint]"]');
  }
);

it.prop(
  "repeated unordered timeout context is canonicalized",
  [nonce, Schema.Boolean],
  ([n, reversed]) => {
    const first = `https://a-${n}.example.invalid`;
    const second = `https://b-${n}.example.invalid`;

    const endpoints = reversed
      ? [second, first, second]
      : [first, first, second];

    expect(scrubTail(`Timeout ${endpoints.join(" ")}`, null)).toContain(
      `"endpoints":["${first}","${second}"]`
    );
  }
);

it.prop(
  "timeout operation names embedded in larger words do not become evidence",
  [nonce, Schema.Literals(["read", "write", "GetObject", "POST"])],
  ([n, operation]) => {
    expect(scrubTail(`Timeout fixture${operation}${n}`, null)).toContain(
      '"operations":[]'
    );
  }
);

it.prop(
  "primary connection evidence takes precedence over downstream timeout text",
  [nonce, Schema.Literals(["connection refused", "connection reset"])],
  ([n, reason]) => {
    expect(scrubTail(`operation ${n} timeout after ${reason}`, null)).toBe(
      `[diagnostic: ${reason}]`
    );
  }
);

it.prop(
  "tails discard oldest diagnostics rather than the evidence immediately before exit",
  [Schema.Int.check(Schema.isBetween({ maximum: 230, minimum: 200 }))],
  ([middle]) => {
    const raw = [
      "connection refused",
      ...Array.from({ length: middle }, () => "unknown"),
      "permission denied",
    ].join("\r\n");

    const retained = scrubTail(`${raw}\r\n`, null);
    expect(retained).not.toContain("connection refused");
    expect(retained.split("\n").at(-1)).toBe("[diagnostic: access denied]");
  }
);

it.prop(
  "the byte budget can cut below 200 lines without splitting a diagnostic",
  [Schema.Int.check(Schema.isBetween({ maximum: 24, minimum: 12 }))],
  ([hosts]) => {
    const line = `Timeout ${Array.from({ length: hosts }, (_, i) => `https://host-${i}.example.invalid`).join(" ")}`;
    const record = scrubTail(line, null);

    const expected = Math.floor(
      65_536 / (new TextEncoder().encode(record).length + 1)
    );

    const retained = scrubTail(`${line}\n`.repeat(200), null).split("\n");
    expect(expected).toBeLessThan(200);
    expect(retained).toEqual(Array.from({ length: expected }, () => record));
  }
);
