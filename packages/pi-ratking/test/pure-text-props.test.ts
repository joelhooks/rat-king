import { it } from "@effect/vitest";
import { sendingOptions } from "@rat-king/ratking-client/compose";
import { renderInboundBody } from "@rat-king/ratking-client/payload";
import { Schema } from "effect";
import { expect } from "vitest";

import {
  clampSummary,
  normalizeSummary,
  withSummaryLead,
} from "../../ratking-client/src/summary.ts";
import {
  clean,
  oneLine,
  paragraphs,
  recordType,
  roleOf,
} from "../src/ui/text.ts";

const integer = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ maximum, minimum }));

const label = Schema.String.check(Schema.isPattern(/^[a-z]{1,12}$/u));

it.prop(
  "summary normalization is idempotent even across mixed whitespace",
  [label, label],
  ([a, b]) => {
    const normalized = normalizeSummary(`\t${a}\r\n\u00A0${b}\t`);
    expect(normalized).toBe(`${a} ${b}`);
    expect(normalizeSummary(normalized)).toBe(normalized);
  }
);

it.prop(
  "whitespace folding can make a long raw summary fit without clipping",
  [label, label],
  ([a, b]) => {
    expect(clampSummary(`${a}${" ".repeat(281)}${b}`)).toBeUndefined();
  }
);

it.prop(
  "a summary exactly 280 units does not clip",
  [Schema.Literals(["a", "b", "ø"])],
  ([letter]) => {
    expect(clampSummary(letter.repeat(280))).toBeUndefined();
  }
);

it.prop(
  "a long token is clipped at the wire budget and its original is returned",
  [integer(281, 380)],
  ([size]) => {
    const full = "x".repeat(size);
    expect(clampSummary(` ${full} `)).toMatchObject({
      full,
      summary: `${"x".repeat(279)}…`,
    });
  }
);

it.prop(
  "a nearby word boundary wins over filling the summary budget",
  [integer(245, 277)],
  ([size]) => {
    const word = "x".repeat(size);
    expect(clampSummary(`${word} ${"y".repeat(80)}`)?.summary).toBe(`${word}…`);
  }
);

it.prop(
  "the summary clamp never leaves half of a surrogate pair before the ellipsis",
  [Schema.Literals(["🪿", "🐀", "🦊"])],
  ([glyph]) => {
    expect(clampSummary(glyph.repeat(160))?.summary).toBe(
      `${glyph.repeat(139)}…`
    );
  }
);

it.prop(
  "a full summary leads rather than trailing the original body",
  [label, label],
  ([lead, body]) => {
    expect(withSummaryLead(lead, body)).toBe(`${lead}\n\n${body}`);
  }
);

it.prop(
  "omitting the summary lead leaves the message unchanged",
  [Schema.String],
  ([body]) => {
    expect(withSummaryLead(undefined, body)).toBe(body);
  }
);

it.prop(
  "explicit false quietness is omitted from the outgoing send options",
  [label],
  ([thread]) => {
    expect(sendingOptions({ quiet: false, thread }).options).toEqual({
      thread,
    });
  }
);

it.prop(
  "send options retain the full overflow separately from the clipped subject",
  [integer(281, 340)],
  ([size]) => {
    const summary = "z".repeat(size);
    const sent = sendingOptions({ summary });
    expect(sent.options.summary).toHaveLength(280);
    expect(sent.clamp?.full).toBe(summary);
  }
);

it.prop(
  "an encrypted preview never drops content even when read-back is enabled",
  [label, integer(0, 10)],
  ([id, limit]) => {
    const body = id.repeat(24);
    expect(
      renderInboundBody(
        "ratking",
        {
          body,
          cc: true,
          encrypted: true,
          id,
          kind: "message",
          verified: true,
        },
        limit,
        true
      )
    ).toBe(body);
  }
);

it.prop(
  "a read-back hint is never offered when the reader cannot fetch the body",
  [label],
  ([id]) => {
    const body = id.repeat(20);
    expect(
      renderInboundBody(
        "ratking",
        {
          body,
          cc: true,
          encrypted: false,
          id,
          kind: "message",
          verified: true,
        },
        1,
        false
      )
    ).toBe(body);
  }
);

it.prop(
  "cleartext clipping stops before an entire grapheme and names the full read target",
  [label, Schema.Literals(["👩‍💻", "á", "🇦🇺"])],
  ([id, cluster]) => {
    const rendered = renderInboundBody(
      "ratking",
      {
        body: `x${cluster.repeat(3)}`,
        cc: true,
        encrypted: false,
        id,
        kind: "message",
        verified: true,
      },
      2,
      true
    );

    expect(rendered).toBe(
      `x…\n(clipped; read the full body with ratking({ action: "read", id: "${id}" }))`
    );
  }
);

it.prop(
  "terminal cleanup strips styles and control bytes without stripping tab spacing",
  [label, label],
  ([a, b]) => {
    expect(clean(`\u001B[31m${a}\u001B[0m\u0000\t${b}`)).toBe(`${a}  ${b}`);
  }
);

it.prop(
  "single-line text folds wrapped input without merging words",
  [label, label],
  ([a, b]) => {
    expect(oneLine(` \t${a}\n  ${b}\r `)).toBe(`${a} ${b}`);
  }
);

it.prop(
  "paragraph projection preserves a blank line between paragraphs",
  [label, label],
  ([a, b]) => {
    expect(paragraphs(`${a}\n\n  \n${b}`, 30)).toEqual([a, "", b]);
  }
);

it.prop(
  "role formatting takes the final structured label component",
  [label, label],
  ([a, b]) => {
    expect(roleOf(`team/${a}`, `Person · group · ${b}`)).toBe(b);
  }
);

it.prop(
  "plain display names do not replace the canonical role segment",
  [label, label],
  ([a, b]) => {
    expect(roleOf(`team/${a}`, b)).toBe(a);
  }
);

it.prop(
  "record summaries retain only the final two collection segments",
  [label, label],
  ([a, b]) => {
    expect(recordType(`record example.test.${a}.${b}`)).toBe(`${a}.${b}`);
  }
);
