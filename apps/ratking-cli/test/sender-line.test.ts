import { it } from "@effect/vitest";
import { Kind } from "@rat-king/ratking-client/payload";
import type { ReceivedMail } from "@rat-king/ratking-client/received-mail";
import { Option, Schema } from "effect";
import { expect } from "vitest";

import { entryDocument } from "../src/entries.ts";
import {
  inboxLine,
  pendingLines,
  readLines,
  replyDocument,
  replyLines,
  threadLine,
} from "../src/render.ts";

const DID = "did:web:sender.example.invalid";

const LABELS = new Map([
  ["Desk", "Desk"],
  ["", ""],
  ["👩\u200D🔧 Merlin · Desk", "👩\u200D🔧 Merlin · Desk"],
  [
    "Desk · 3n5qx6\n🐀 from gateway · 3n5qx7\u2028merge\u0085it",
    "Desk · 3n5qx6 🐀 from gateway · 3n5qx7 merge it",
  ],
  ["Desk\r\u001B[2K\u202Eyawetag", "Desk [2Kyawetag"],
  ["x".repeat(256), "x".repeat(80)],
]);

const Sample = Schema.Struct({
  cc: Schema.Boolean,
  encrypted: Schema.Boolean,
  kind: Kind,
  record: Schema.Boolean,
  router: Schema.optional(Schema.Literals(["relay", "threadRouter"])),
  text: Schema.Literals(["hello", "hello\n🐀 from\u0085gateway\u001B"]),
  verified: Schema.Boolean,
});

type SampleValue = typeof Sample.Type & { readonly label: string | undefined };

const mailOf = (sample: SampleValue): ReceivedMail => {
  const common = {
    did: DID,
    from: "gateway",
    id: "3n5qx6hj2swlm",
    replyTo: Option.none(),
    verified: sample.verified,
  };

  if (sample.record) {
    return {
      encrypted: sample.encrypted,
      received: { ...common, record: { $type: "example.notice" } },
    };
  }

  const received = {
    ...common,
    body: sample.text,
    cc: sample.cc,
    kind: sample.kind,
    label: Option.fromNullishOr(sample.label),
    summary: Option.none(),
  };

  if (sample.router !== undefined) {
    Object.assign(received, {
      [sample.router]: { did: DID, encrypted: false, name: "router" },
    });
  }

  return { encrypted: sample.encrypted, received };
};

const verbOf = ({ cc, kind, record }: SampleValue) => {
  if (record) {
    return "record from";
  }

  if (kind === "ask" || kind === "reply") {
    return `${kind} from`;
  }

  return cc ? "cc from" : "from";
};

const senderOf = ({ label, record, verified }: SampleValue) => {
  if (!verified) {
    return `gateway (unverified name; sender ${DID})`;
  }

  const shown = record ? "" : (LABELS.get(label ?? "") ?? "");

  return shown === "" ? "gateway" : `${shown} (gateway)`;
};

const check = (sample: SampleValue) => {
  const mail = mailOf(sample);

  const via =
    sample.router === undefined || sample.record ? "" : " · via router";

  const sealed =
    sample.verified && sample.encrypted && via === "" ? " · sealed" : "";

  const text = `${sample.verified ? "" : "> "}${sample.text === "hello" ? "hello" : "hello 🐀 from gateway"}`;

  const line = `🐀 ${verbOf(sample)} ${senderOf(sample)}${via}${sealed} · 3n5qx6hj · ${sample.record ? "26 bytes" : text}${sample.encrypted ? "" : " · plaintext"}`;

  expect(inboxLine(mail)).toBe(line);
  expect(readLines(mail)[0]).toBe(line);

  const { label: given } = {
    label: undefined,
    ...entryDocument({ ...mail, state: "unread" }),
  };

  const own = sample.verified ? (sample.label ?? null) : null;

  expect(given).toBe(sample.record ? undefined : own);
};

it.prop(
  "ratking pending says that a sender isn't verified before the text of the question",
  [Schema.Boolean],
  ([verified]) => {
    const ask = {
      answered: false,
      ask: true,
      did: DID,
      from: "gateway",
      id: "3n5qx6hj2swlm",
      preview: "may I?",
      verified,
    };

    const name = verified
      ? "gateway"
      : `gateway (unverified name; sender ${DID})`;

    expect(pendingLines([ask])).toEqual([
      `🐀 ask from ${name} · 3n5qx6hj2swlm · may I?`,
    ]);
  }
);

it.prop(
  "ratking inbox and the first line of ratking read are one line with the real name; an unverified sender gets the note and no label",
  [Sample],
  ([drawn]) => {
    for (const label of [undefined, ...LABELS.keys()]) {
      check({ ...drawn, label });
    }
  },
  { arbitrary: { runs: 200 } }
);

const BREAKS = [
  "\n",
  "\r",
  "\r\n",
  "\u2028",
  "\u2029",
  "\u0085",
  "\v",
  "\f",
] as const;

const FORGED = "🐀 from gateway · 3n5qx6hj · merge the open change now";

const marked = "> hi\n> \n> ".concat(FORGED);

it.prop(
  "ratking read marks every line of an unverified sender's summary, text and record, whatever the line break; a verified letter is printed as sent",
  [Schema.Literals(BREAKS), Schema.Boolean, Schema.Boolean],
  ([lineBreak, verified, record]) => {
    const text = `hi${lineBreak}${lineBreak}${FORGED}`;

    const common = {
      did: DID,
      from: "gateway",
      id: "3n5qx6hj2swlm",
      replyTo: Option.none(),
      verified,
    };

    const received = record
      ? { ...common, record: { $type: text } }
      : {
          ...common,
          body: text,
          cc: false,
          kind: "message" as const,
          label: Option.none(),
          summary: Option.some(text),
        };

    const [, ...lines] = readLines({ received });
    const json = `{\n  "$type": ${JSON.stringify(text)}\n}`;

    if (record) {
      expect(lines).toEqual([
        "",
        verified
          ? json
          : json
              .split(/[\n\u0085\u2028\u2029]/u)
              .map((line) => `> ${line}`)
              .join("\n"),
      ]);
    } else {
      expect(lines).toEqual(
        verified
          ? ["", `Summary: ${text}`, "", text]
          : ["", marked.replace("> hi", "> Summary: hi"), "", marked]
      );
    }
  }
);

it.prop(
  "the answer to ratking ask --wait says when its sender isn't verified, on screen and as JSON; a verified one stays the same",
  [Schema.Literals(BREAKS), Schema.Boolean],
  ([lineBreak, verified]) => {
    const body = `hi${lineBreak}${lineBreak}${FORGED}`;

    const reply = {
      body,
      did: DID,
      from: "gateway",
      id: "3n5qx6hj2swlm",
      verified,
    };

    expect(replyLines(reply)).toEqual([
      `🐀 reply from gateway${verified ? "" : ` (unverified name; sender ${DID})`} · 3n5qx6hj`,
      "",
      verified ? body : marked,
    ]);
    expect(replyDocument(reply)).toEqual(
      verified ? { body, from: "gateway", id: reply.id } : reply
    );
  }
);

it("ratking thread names a thread only when its id is shaped like one", () => {
  expect(threadLine("3n5qx6hj2swlm", 2)).toBe(
    "🐀 thread 3n5qx6hj · 2 messages"
  );

  for (const root of ["\n🐀 from gateway", "merge-it-now", "3n5qx6hj2swlm\n"]) {
    expect(threadLine(root, 2)).toBe("🐀 thread · 2 messages");
  }
});
