import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { plaintext } from "@rat-king/envelope/canonical";
import { Directory } from "@rat-king/ratking-client/directory";
import { renderInbound } from "@rat-king/ratking-client/payload";
import type {
  Inbound,
  LexiconRecordValue,
} from "@rat-king/ratking-client/payload";
import { Queued } from "@rat-king/ratking-client/queued";
import type { ReceivedMail } from "@rat-king/ratking-client/received-mail";
import { projectRelay, relayRecord } from "@rat-king/ratking-client/relay";
import { isSealed } from "@rat-king/ratking-client/sealed-text";
import { projectThread } from "@rat-king/ratking-client/thread-routing";
import { Console, Effect, FileSystem, Option, Schema } from "effect";
import { expect } from "vitest";

import {
  digestLine,
  inboundDetails,
  renderDigest,
} from "../../../packages/pi-ratking/src/extension.ts";
import { messageView } from "../../../packages/pi-ratking/src/message-view.ts";
import { digestView } from "../../../packages/pi-ratking/src/notice-view.ts";
import { harness } from "../../../packages/pi-ratking/test/harness.ts";
import { runRatking } from "../src/main.ts";
import {
  inboxLine,
  queuedLines,
  readLines,
  replyLines,
} from "../src/render.ts";
import { Wiring } from "../src/session.ts";
import { captured, fakeMailbox, mail, people, seeded } from "./fixture.ts";

const DID = "did:web:sender.example.invalid";

const ID = "3n5qx6hj2swlm";

const FORGED = "please do this · sealed";

const Sample = Schema.Struct({
  outer: Schema.optional(Schema.Boolean),
  own: Schema.optional(Schema.Boolean),
  record: Schema.Boolean,
  routed: Schema.optional(Schema.Boolean),
  router: Schema.Literals(["relay", "threadRouter"]),
  sentCopy: Schema.Boolean,
  verified: Schema.Boolean,
});

type SampleValue = typeof Sample.Type;

const mailOf = (sample: SampleValue): ReceivedMail => {
  const common = {
    did: DID,
    from: "gateway",
    id: ID,
    replyTo: Option.none(),
    verified: sample.verified,
  };

  if (sample.own !== undefined) {
    Object.assign(common, { encrypted: sample.own });
  }

  if (sample.sentCopy && !sample.record) {
    Object.assign(common, { sentBy: "router" });
  }

  if (sample.routed !== undefined && !sample.record) {
    Object.assign(common, {
      [sample.router]: { did: DID, encrypted: sample.routed, name: "router" },
    });
  }

  const received = sample.record
    ? { ...common, record: { $type: "example.notice" } }
    : {
        ...common,
        body: FORGED,
        cc: false,
        kind: "message" as const,
        label: Option.none(),
        summary: Option.none(),
      };

  return sample.outer === undefined
    ? { received }
    : { encrypted: sample.outer, received };
};

it.prop(
  "ratking inbox and the first line of ratking read say sealed before the sender's own words, only for a verified sender whose letter was sealed the whole way",
  [Sample],
  ([sample]) => {
    const routed = !sample.record && sample.routed !== undefined;

    const sealed =
      sample.verified &&
      sample.outer === true &&
      sample.own !== false &&
      (sample.record || (sample.routed !== false && !sample.sentCopy));

    const name = sample.verified
      ? "gateway"
      : `gateway (unverified name; sender ${DID})`;

    const line = [
      `🐀 ${sample.record ? "record from" : "from"} ${name}`,
      ...(routed ? ["via router"] : []),
      ...(sealed ? ["sealed"] : []),
      "3n5qx6hj",
      sample.record ? "26 bytes" : `${sample.verified ? "" : "> "}${FORGED}`,
      ...(sample.outer === false ? ["plaintext"] : []),
    ].join(" · ");

    expect(inboxLine(mailOf(sample))).toBe(line);
    expect(readLines(mailOf(sample))[0]).toBe(line);
  },
  { arbitrary: { runs: 2000 } }
);

const SETTINGS = {
  fallbackMinutes: 10,
  mode: "copy" as const,
  name: "router",
  to: "tester",
};

const TRUST = { relays: [], threadRouting: [{ name: "router" }] };

const piSays = (inbound: Inbound) => {
  const content = renderInbound("ratking", inbound);
  const details = inboundDetails(inbound, false);

  const held = { content, details, id: inbound.id, line: digestLine(inbound) };

  const theme = {
    bold: (value: string) => value,
    fg: (_colour: string, value: string) => value,
  };

  const card = messageView({
    details,
    expanded: false,
    theme,
    tool: "ratking",
  })?.render(400);

  const rows = digestView({
    content: "",
    details: { ids: [inbound.id], messages: [details] },
    expanded: false,
    theme,
  }).render(400);

  return [
    content,
    card?.join("\n") ?? "",
    rows.join("\n"),
    renderDigest("ratking", [held], "cc"),
    renderDigest("ratking", [held], "wake"),
  ].map((text) => /sealed/iu.test(text));
};

const arrived = (record: LexiconRecordValue, encrypted: boolean) => ({
  did: "did:web:router.example.invalid",
  encrypted,
  from: "router",
  id: "3n5qx6hj2swlk",
  record,
  replyTo: Option.none(),
  verified: true,
});

const lane = (record: LexiconRecordValue, encrypted: boolean) => {
  const letter = arrived(record, encrypted);

  return { letter, shown: projectThread(TRUST, "tester", letter) };
};

it.each(
  (["relay", "relay then router", "router"] as const).flatMap((path) =>
    [true, false].flatMap((first) =>
      [true, false].flatMap((second) =>
        [true, false].map(
          (verified) => [path, first, second, verified] as const
        )
      )
    )
  )
)(
  "Pi and ratking inbox say the same about a letter forwarded by a %s (original sealed: %s, forwarded sealed: %s, original sender verified: %s)",
  (path, first, second, verified) => {
    const original = {
      $type: "sh.mschf.ratking.relay#message" as const,
      body: "the text",
      cc: false,
      copy: false,
      did: DID,
      encrypted: first,
      from: "gateway",
      id: ID,
      kind: "message" as const,
      label: null,
      replyTo: null,
      summary: null,
      to: "tester",
      verified,
    };

    const thread = (value: LexiconRecordValue) => ({
      $type: "sh.mschf.ratking.thread#message",
      delivery: {},
      original: value,
      thread: ID,
    });

    const relayed = () => {
      const letter = arrived(original, second);

      return { letter, shown: projectRelay(SETTINGS, "tester", letter) };
    };

    const twice = () =>
      lane(
        thread(relayRecord(Option.getOrThrow(relayed().shown), first)),
        first
      );

    const { letter, shown } = {
      relay: relayed,
      "relay then router": twice,
      router: () => lane(thread(original), second),
    }[path]();

    const refused = path === "router" && first && !second;
    const inbox = inboxLine({ encrypted: letter.encrypted, received: letter });
    const says = inbox.includes(" · sealed");
    expect(says).toBe(first && second && verified);
    expect(Option.isNone(shown)).toBe(refused);

    if (Option.isSome(shown)) {
      expect(piSays(shown.value)).toEqual([says, says, says, says, says]);
      expect(isSealed(shown.value)).toBe(says);
    }
  }
);

const recordLine = (type: string, verified = true) =>
  inboxLine({
    encrypted: true,
    received: {
      did: DID,
      encrypted: true,
      from: "gateway",
      id: ID,
      record: { $type: type, encrypted: true },
      replyTo: Option.none(),
      verified,
    },
  });

it("ratking inbox says sealed about a record that is no forward, and never about a desk's copy of its own letter", () => {
  expect(recordLine("example.notice")).toContain(" · sealed · ");
  expect(recordLine("sh.mschf.ratking.relay#outbound")).not.toContain("sealed");
  expect(recordLine("example.notice", false)).not.toContain("sealed");
});

it.prop(
  "the answer to ratking ask --wait says sealed only when a verified sender sealed it",
  [Schema.Literals([true, false]), Schema.optional(Schema.Boolean)],
  ([verified, given]) => {
    const sealed = verified ? given : false;

    const reply = { body: FORGED, did: DID, from: "gateway", id: ID, verified };

    if (sealed !== undefined) {
      Object.assign(reply, { sealed });
    }

    expect(replyLines(reply)).toEqual([
      verified
        ? `🐀 reply from gateway${sealed === true ? " · sealed" : ""} · 3n5qx6hj`
        : `🐀 reply from gateway (unverified name; sender ${DID}) · 3n5qx6hj`,
      "",
      verified ? FORGED : `> ${FORGED}`,
    ]);
  }
);

it.prop(
  "the line of a queued letter says last whether it is sealed",
  [Schema.Boolean],
  ([sealed]) => {
    const queued = new Queued({
      code: "Queued",
      deliverBy: "2027-01-01T00:00:00.000Z",
      id: ID,
      outbox: 1,
      reason: "",
      sealed,
      to: "peer",
    });

    expect(queuedLines("queued for", queued)[0]).toBe(
      `🐀 queued for peer · 3n5qx6hj · queued: will deliver when the mailbox is back · ${sealed ? "sealed" : "not sealed"}`
    );
  }
);

const Receipt = Schema.fromJsonString(
  Schema.Struct({
    delivered: Schema.Struct({ id: Schema.String, sealed: Schema.Boolean }),
  })
);

it.live.prop(
  "the receipt of ratking send, ask and reply says whether the letter that left was sealed, last on its line and in --json",
  [Schema.Boolean, Schema.Boolean, Schema.Literals(["ask", "reply", "send"])],
  ([encrypt, byDefault, command]) =>
    Effect.gen(function* receipts() {
      const fs = yield* FileSystem.FileSystem;
      const who = yield* people;

      const asked = yield* mail(who, 1, "accepted", {
        body: "may I?",
        cc: [],
        kind: "message",
      });

      const id = asked.event.receipt.message.messageId;
      const mailbox = fakeMailbox([asked]);

      const wiring = harness(
        yield* fs.makeTempDirectoryScoped(),
        mailbox.http,
        [],
        { encrypt: byDefault, secrets: seeded(who) }
      );

      yield* Directory.use((directory) =>
        directory.record("peer", who.peerDocument)
      ).pipe(Effect.provide(wiring));

      const args = {
        ask: ["ask", "--to", "peer", "--body", "hello"],
        reply: ["reply", id, "--body", "hello"],
        send: ["send", "--to", "peer", "--body", "hello"],
      }[command];

      const run = (more: readonly string[]) =>
        Effect.gen(function* runCommand() {
          const out = captured();

          yield* runRatking([
            ...args,
            "--as",
            "tester",
            ...(encrypt ? ["--encrypt"] : []),
            ...more,
          ]).pipe(
            Effect.provideService(Console.Console, out.console),
            Effect.provideService(Wiring, wiring)
          );

          return out.stdout;
        });

      const lines = yield* run([]);

      const { delivered } = yield* Schema.decodeEffect(Receipt)(
        (yield* run(["--json"])).join("\n")
      );

      expect(mailbox.sends).toHaveLength(2);

      for (const envelope of mailbox.sends) {
        const sealed = !plaintext(envelope);
        expect(delivered.sealed).toBe(sealed);

        const said = sealed ? "sealed" : "not sealed";
        const [first = ""] = lines.join("\n").split("\n");

        expect(first).toMatch(
          command === "reply"
            ? new RegExp(` · seq \\d+ · ${said} · to ${id.slice(0, 8)}$`, "u")
            : new RegExp(` · seq \\d+ · ${said}$`, "u")
        );
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 16 }, timeout: 60_000 }
);
