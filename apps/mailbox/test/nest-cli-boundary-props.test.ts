import { it } from "@effect/vitest";
import { Schema } from "effect";
import { expect } from "vitest";

import { classify, parseDrain } from "../../../stacks/nest/drain.ts";
import {
  oneLine,
  parseSend,
  refused,
  render,
  Verdicts,
  wrappedArgs,
} from "../../../stacks/nest/send.ts";

const n = Schema.Int.check(Schema.isBetween({ maximum: 5000, minimum: 1 }));

const identity = (id: number) => `fixture-${id}`;

const sender = (id: number) => [
  "--as",
  identity(id),
  "--to",
  `team/reader-${id}`,
];

const message = (id: number) => [
  ...sender(id),
  "--body",
  `body ${id}`,
  "--summary",
  `summary ${id}`,
];

const tid = (id: number) =>
  `aaaaaaa${id
    .toString(8)
    .padStart(6, "0")
    .replaceAll(/[0-7]/gu, (digit) => "abcdefgh".charAt(Number(digit)))}`;

it.prop(
  "drain carries both explicit numeric limits without interchanging them",
  [n, n],
  ([max, wait]) => {
    expect(
      parseDrain("drain", [
        "--wait",
        `${wait}`,
        "--max",
        `${max}`,
        "--as",
        identity(max),
      ])
    ).toMatchObject({ success: { as: identity(max), ids: [], max, wait } });
  }
);

it.prop("drain refuses a limit above the batch allocation cap", [n], ([id]) => {
  expect(
    parseDrain("drain", ["--as", identity(id), "--max", `${10_000 + id}`])
  ).toMatchObject({ failure: { code: 2 } });
});

it.prop("drain refuses to wait beyond one day", [n], ([id]) => {
  expect(
    parseDrain("drain", ["--as", identity(id), "--wait", `${86_400 + id}`])
  ).toMatchObject({ failure: { code: 2 } });
});

it.prop(
  "drain bounds reject alternate numeric syntax instead of coercing it",
  [n, Schema.Literals(["+", " ", "0x"])],
  ([id, prefix]) => {
    expect(
      parseDrain("drain", ["--as", identity(id), "--max", `${prefix}${id}`])
    ).toMatchObject({ failure: { code: 2 } });
  }
);

it.prop(
  "a repeated drain flag is refused rather than silently overriding the first",
  [n, Schema.Literals(["--max", "--wait"])],
  ([id, flag]) => {
    expect(
      parseDrain("drain", [
        "--as",
        identity(id),
        flag,
        `${id}`,
        flag,
        `${id + 1}`,
      ])
    ).toMatchObject({ failure: { code: 2 } });
  }
);

it.prop(
  "ack retains an ordered list of explicit IDs even around the identity flag",
  [n],
  ([id]) => {
    const ids = [tid(id), tid(id + 1)];
    expect(
      parseDrain("ack", [tid(id), "--as", identity(id), tid(id + 1)])
    ).toMatchObject({ success: { ids } });
  }
);

it.prop(
  "ack refuses a mixed batch with even one mistyped ID",
  [n, Schema.Literals(["1", "_", "Z"])],
  ([id, invalid]) => {
    expect(
      parseDrain("ack", [
        "--as",
        identity(id),
        tid(id),
        `${invalid}${tid(id + 1).slice(1)}`,
      ])
    ).toMatchObject({ failure: { code: 2 } });
  }
);

it.prop(
  "ack cannot execute a drain command while settling explicit IDs",
  [n],
  ([id]) => {
    expect(
      parseDrain("ack", [
        "--as",
        identity(id),
        tid(id),
        "--exec",
        `worker-${id}`,
      ])
    ).toMatchObject({ failure: { code: 2 } });
  }
);

it.prop(
  "a held lease reports a distinct retry state and never claims a read",
  [n],
  ([id]) => {
    const failure = classify({ error: "LeaseHeld", reason: `held ${id}` });
    expect(failure.code).toBe(4);
    expect(failure.reason).toContain("nothing was read");
  }
);

it.prop(
  "drain separates refused requests from transport failures",
  [
    Schema.Literals(["Retired", "AuthRequired", "Forbidden", "InvalidRequest"]),
    n,
  ],
  ([error, id]) => {
    expect(classify({ error, reason: `failure ${id}` }).code).toBe(2);
    expect(
      classify({ error: `Transport${id}`, reason: `failure ${id}` }).code
    ).toBe(3);
  }
);

it.prop(
  "an encrypted send handles flags after the boolean and keeps all cc recipients ordered",
  [n],
  ([id]) => {
    const cc = [`team/first-${id}`, `team/second-${id}`];
    expect(
      parseSend([
        "--encrypt",
        ...message(id),
        ...cc.flatMap((name) => ["--cc", name]),
      ])
    ).toMatchObject({
      success: {
        body: `body ${id}`,
        cc,
        encrypt: true,
        to: `team/reader-${id}`,
      },
    });
  }
);

it.prop(
  "send refuses ambiguous body and record delivery modes",
  [n],
  ([id]) => {
    expect(
      parseSend([
        ...message(id),
        "--record",
        `record-${id}.json`,
        "--type",
        "org.example.record",
      ])
    ).toHaveProperty("failure");
  }
);

it.prop(
  "record sends need type and file together, while body sends cannot carry a type flag",
  [n],
  ([id]) => {
    expect(
      parseSend([...sender(id), "--record", `record-${id}.json`])
    ).toHaveProperty("failure");
    expect(
      parseSend([...message(id), "--type", "org.example.record"])
    ).toHaveProperty("failure");
  }
);

it.prop(
  "record sends synthesize a summary if none was supplied",
  [n],
  ([id]) => {
    expect(
      parseSend([
        ...sender(id),
        "--record",
        `record-${id}.json`,
        "--type",
        "org.example.record",
      ])
    ).toMatchObject({
      success: {
        body: "",
        record: `record-${id}.json`,
        summary: "record",
        type: "org.example.record",
      },
    });
  }
);

it.prop(
  "a body send with a whitespace-only summary refuses instead of emitting a blank lead",
  [Schema.Literals([" ", "\t", "\n", "\r\n"]), n],
  ([space, id]) => {
    expect(
      parseSend([
        ...sender(id),
        "--body",
        `${id}`,
        "--summary",
        space.repeat(id),
      ])
    ).toHaveProperty("failure");
  }
);

it.prop(
  "a bad cc name refuses the send even when the primary recipient is valid",
  [n],
  ([id]) => {
    expect(
      parseSend([...message(id), "--cc", `team//bad-${id}`])
    ).toHaveProperty("failure");
  }
);

it.prop(
  "repeating the primary recipient does not redirect the send",
  [n],
  ([id]) => {
    expect(
      parseSend([...message(id), "--to", `other/reader-${id}`])
    ).toHaveProperty("failure");
  }
);

it.prop(
  "deprecated send translates only --as values, leaving identical body text literal",
  [n],
  ([id]) => {
    const old = `rat_king_agent_team_reader_${id}_identity`;
    expect(wrappedArgs(["--as", old, "--body", old])).toEqual([
      "send",
      "--json",
      "--as",
      `team-reader-${id}`,
      "--body",
      old,
    ]);
  }
);

it.prop(
  "deprecated send preserves current names and their slash separators",
  [n],
  ([id]) => {
    const name = `team/reader-${id}`;
    expect(wrappedArgs(["--as", name])).toEqual([
      "send",
      "--json",
      "--as",
      name,
    ]);
  }
);

it.prop(
  "ordinary send errors flatten visual line breaks and bound the rendered reason",
  [n, Schema.Literals(["\t", "\r\n", "\u00A0"])],
  ([id, separator]) => {
    const heading = `problem ${id}`;
    const text = `${separator}${heading}${separator.repeat(3)}${"x".repeat(300)}`;
    expect(oneLine(text)).toBe(
      `${heading} ${"x".repeat(239 - heading.length)}`
    );
  }
);

it.prop(
  "an uncertain send warns about duplicates only if delivery might have happened",
  [n, Schema.Boolean],
  ([id, sent]) => {
    const output = render(
      Verdicts.Uncertain({ reason: `network ${id}`, sent })
    );

    expect(output.code).toBe(3);
    expect(output.stderr).toContain(
      sent ? "a resend can duplicate it" : "a retry is safe"
    );
    expect(output.stdout).toBeUndefined();
  }
);

it.prop(
  "record validation refusals keep multiline detail but cannot claim success",
  [n, Schema.Literals(["InvalidRecord", "ReaderCannotRender"])],
  ([id, code]) => {
    expect(render(refused(code, `first ${id}\nsecond ${id}`))).toEqual({
      code: 2,
      stderr: `NOT SENT: ${code}. first ${id}\nsecond ${id}`,
      stdout: undefined,
    });
  }
);
