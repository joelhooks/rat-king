import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Directory } from "@rat-king/ratking-client/directory";
import { Inbox, NotDelivered, RatKing } from "@rat-king/ratking-client/ratking";
import { Console, Context, Effect, FileSystem, Layer, Schema } from "effect";
import { expect } from "vitest";

import {
  runAction,
  ToolParams,
} from "../../../packages/pi-ratking/src/tool.ts";
import { harness } from "../../../packages/pi-ratking/test/harness.ts";
import { runRatking } from "../../ratking-cli/src/main.ts";
import { Wiring } from "../../ratking-cli/src/session.ts";
import {
  captured,
  fakeMailbox,
  people,
  seeded,
  socketLayer,
} from "../../ratking-cli/test/fixture.ts";
import { stdio } from "./stdio.ts";

const tool = (params: Schema.Json) =>
  Schema.decodeUnknownEffect(ToolParams)(params).pipe(
    Effect.flatMap((value) => runAction("ratking", "10 minutes", value))
  );

const deadline = Schema.Int.check(
  Schema.isBetween({ maximum: 100_000, minimum: 1 })
);

for (const edge of ["cli", "mcp", "pi"] as const) {
  it.live.prop(
    `${edge} retains its identity, delivery, deadline and refusal contract`,
    [deadline],
    ([dueBy]) =>
      Effect.gen(function* project() {
        const fs = yield* FileSystem.FileSystem;
        const who = yield* people;
        const mailbox = fakeMailbox([]);
        const deadlines: (number | undefined)[] = [];
        let sends = 0;

        const wiring = harness(
          yield* fs.makeTempDirectoryScoped(),
          mailbox.http,
          [],
          { secrets: seeded(who) }
        ).pipe(
          Layer.provideMerge(socketLayer),
          Layer.flatMap((context) => {
            const client = Context.get(context, RatKing);

            return Layer.succeedContext(
              Context.add(
                context,
                RatKing,
                RatKing.of({
                  ...client,
                  ask: (to, body, timeout, options) => {
                    deadlines.push(options?.dueBy);

                    return client.ask(to, body, timeout, options);
                  },
                  send: (to, body, options) => {
                    sends += 1;

                    return body === "uncertain"
                      ? Effect.fail(
                          new NotDelivered({
                            code: "Uncertain",
                            reason: "lost acknowledgement",
                          })
                        )
                      : client.send(to, body, options);
                  },
                })
              )
            );
          })
        );

        const cli = Effect.fn("Projection.cli")(function* cli(
          args: readonly string[]
        ) {
          const capture = captured();
          const saved = process.exitCode;

          try {
            process.exitCode = undefined;
            yield* runRatking([...args, "--as", "tester", "--json"]).pipe(
              Effect.provideService(Console.Console, capture.console),
              Effect.provideService(Wiring, wiring)
            );

            const output =
              capture.stdout[0]?.startsWith("{") === true
                ? capture.stdout
                : capture.stderr.slice(-1);

            return {
              code: process.exitCode ?? 0,
              output: yield* Schema.decodeEffect(
                Schema.fromJsonString(Schema.Json)
              )(output.join("\n")),
            };
          } finally {
            process.exitCode = saved;
          }
        });

        const base = { message: "hello", summary: "fixture", to: "peer" };
        const flags = ["--to", "peer", "--summary", "fixture", "--body"];
        const fraction = dueBy + 0.5;

        yield* Effect.gen(function* invoke() {
          yield* (yield* Directory).record("peer", who.peerDocument);
          const identity = { did: who.tester.did, name: "tester" };

          if (edge === "cli") {
            expect(yield* cli(["whoami"])).toMatchObject({
              code: 0,
              output: {
                ...identity,
                command: "whoami",
                key: { held: true },
                ok: true,
              },
            });
            expect(yield* cli(["send", ...flags, "hello"])).toMatchObject({
              code: 0,
              output: { command: "send", ok: true },
            });
            expect(yield* cli(["ask", ...flags, "hello"])).toMatchObject({
              code: 0,
              output: {
                command: "ask",
                delivered: { to: "peer" },
                replyMailbox: "tester",
              },
            });
            expect(
              yield* cli(["ask", ...flags, "hello", "--due-by", String(dueBy)])
            ).toMatchObject({ code: 0, output: { ok: true } });
            expect(
              yield* cli([
                "ask",
                ...flags,
                "hello",
                "--due-by",
                String(fraction),
              ])
            ).toMatchObject({ code: 2, output: { failed: "ratking ask" } });
            expect(
              yield* cli(["ask", ...flags, "hello", "--quiet"])
            ).toMatchObject({
              code: 2,
              output: { error: { tag: "QuietAsk" }, ok: false },
            });
            expect(yield* cli(["send", ...flags, "uncertain"])).toMatchObject({
              code: 3,
              output: { error: { tag: "Uncertain" }, ok: false },
            });
          } else if (edge === "mcp") {
            const mcp = yield* stdio("tester");
            expect(yield* mcp.call("whoami")).toEqual(identity);
            expect(yield* mcp.call("send", base)).toMatchObject({
              delivered: { to: "peer" },
            });
            expect(yield* mcp.call("ask", base)).toMatchObject({
              delivered: { to: "peer" },
            });
            expect(yield* mcp.call("ask", { ...base, dueBy })).toMatchObject({
              delivered: { to: "peer" },
            });
            expect(
              yield* mcp.request("tools/call", {
                arguments: { ...base, dueBy: fraction },
                name: "ask",
              })
            ).toMatchObject({ error: { code: -32_602 } });
            expect(
              yield* mcp.call("ask", { ...base, quiet: true })
            ).toMatchObject({ failed: "QuietAsk" });
            expect(
              yield* mcp.call("send", { ...base, message: "uncertain" })
            ).toMatchObject({
              failed: "Uncertain",
              why: "lost acknowledgement",
            });
          } else {
            yield* (yield* Inbox).attach("tester");
            expect(Schema.is(ToolParams)({ action: "whoami" })).toBe(false);
            expect((yield* tool({ action: "status" })).text).toContain(
              `tester (${identity.did})`
            );
            expect(yield* tool({ ...base, action: "send" })).toMatchObject({
              details: { to: "peer" },
              isError: false,
            });
            expect(yield* tool({ ...base, action: "ask" })).toMatchObject({
              details: { to: "peer" },
              isError: false,
            });
            expect(
              yield* tool({ ...base, action: "ask", dueBy })
            ).toMatchObject({ isError: false });
            expect(
              yield* tool({ ...base, action: "ask", dueBy: fraction })
            ).toMatchObject({ isError: false });
            expect(
              yield* tool({ ...base, action: "ask", quiet: true })
            ).toMatchObject({ details: { code: "QuietAsk" }, isError: true });
            expect(
              yield* tool({ ...base, action: "send", message: "uncertain" })
            ).toMatchObject({ details: { code: "Uncertain" }, isError: true });
          }
        }).pipe(Effect.provide(wiring));

        expect(deadlines).toEqual(
          edge === "pi"
            ? [undefined, dueBy, fraction, undefined]
            : [undefined, dueBy, undefined]
        );
        expect(sends).toBe(2);
        expect(mailbox.sends).toHaveLength(edge === "pi" ? 4 : 3);
        expect(
          mailbox.sends.every(
            ({ aad }) =>
              aad.recipientDid === who.peer.did &&
              aad.senderDid === who.tester.did
          )
        ).toBe(true);
        expect(mailbox.lease()).toBeUndefined();
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { arbitrary: { runs: 2 }, timeout: 30_000 }
  );
}
