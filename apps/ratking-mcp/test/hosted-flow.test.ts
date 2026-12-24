/* oxlint-disable typescript/promise-function-async -- The official MCP SDK client is the Promise boundary under test. */
import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import type { Notification } from "@modelcontextprotocol/sdk/types.js";
import { Directory } from "@rat-king/ratking-client/directory";
import { Effect, FileSystem, Layer, Schema } from "effect";
import { expect } from "vitest";

import { harness } from "../../../packages/pi-ratking/test/harness.ts";
import type { Mail } from "../../ratking-cli/test/fixture.ts";
import {
  fakeMailbox,
  mail,
  people,
  seeded,
  socketLayer,
} from "../../ratking-cli/test/fixture.ts";
import { INBOX_URI } from "../src/hosted/mcp.ts";
import { ACCESS_FIELD, REFRESH_FIELD } from "../src/hosted/wire.ts";
import {
  authorize,
  connected,
  hosted,
  MemoryProvider,
  SIGNING_KEY,
} from "./hosted.ts";
import { stdio } from "./stdio.ts";

const Body = Schema.String.check(
  Schema.isMinLength(12),
  Schema.isMaxLength(40),
  Schema.isPattern(/^[a-z]+$/u)
);

const LogLine = Schema.fromJsonString(
  Schema.Struct({
    event: Schema.String,
    ids: Schema.optionalKey(Schema.Array(Schema.String)),
    tool: Schema.optionalKey(Schema.String),
  })
);

const Listed = Schema.Struct({ tools: Schema.Array(Schema.Json) });

const eventually = (check: () => boolean, label: string) =>
  Effect.gen(function* poll() {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (check()) {
        return true;
      }

      yield* Effect.sleep("100 millis");
    }

    return yield* Effect.die(new Error(`Timed out waiting for ${label}`));
  });

it.live.prop(
  "an SDK client completes DCR, PKCE consent and token exchange, lists tools, calls pending, hears new mail through a resource subscription, and no log line carries a secret",
  [Body],
  ([body]) =>
    Effect.gen(function* flow() {
      const mails: Mail[] = [];

      const server = yield* hosted(mails);

      const minted: string[] = [];

      const provider = new MemoryProvider();

      const consent = yield* authorize(
        server.resourceUrl,
        provider,
        (clientId) =>
          server.grants.state
            .mintConsentCode("tester", 600, clientId)
            .pipe(Effect.tap((code) => Effect.sync(() => minted.push(code))))
      );

      const code = minted[0] ?? "missing";

      expect(new URL(consent.location).origin).toBe("http://127.0.0.1:9");

      const received: Notification[] = [];

      const client = yield* connected(
        server.resourceUrl,
        provider,
        (notification) => {
          received.push(notification);
        }
      );

      expect(client.getServerVersion()?.name).toBe("ratking-mcp");

      const listed = yield* Effect.promise(() => client.listTools());

      const annotations = new Map(
        listed.tools.map((tool) => [tool.name, tool.annotations])
      );

      for (const name of ["inbox", "read", "pending"]) {
        expect(annotations.get(name)?.readOnlyHint).toBe(true);
      }

      for (const name of ["send", "reply", "ack"]) {
        expect(annotations.get(name)?.readOnlyHint).toBe(false);
        expect(annotations.get(name)?.destructiveHint).toBe(false);
      }

      const pending = yield* Effect.promise(() =>
        client.callTool({ arguments: {}, name: "pending" })
      );

      expect(pending.structuredContent).toEqual({ pending: [] });

      expect(client.getServerCapabilities()?.resources?.subscribe).toBe(true);

      yield* Effect.promise(() => client.subscribeResource({ uri: INBOX_URI }));

      const arrived = yield* mail(server.who, 1, "accepted", {
        body,
        cc: [],
        kind: "ask",
        thread: "thread-1",
      });

      mails.push(arrived);

      yield* eventually(() => received.length > 0, "resources/updated");

      expect(received[0]).toEqual({
        jsonrpc: "2.0",
        method: "notifications/resources/updated",
        params: { uri: INBOX_URI },
      });

      const inbox = yield* Effect.promise(() =>
        client.readResource({ uri: INBOX_URI })
      );

      const id = arrived.event.receipt.message.messageId;

      expect(JSON.stringify(inbox.contents)).toContain(id);

      const read = yield* Effect.promise(() =>
        client.callTool({ arguments: { id }, name: "read" })
      );

      expect(JSON.stringify(read.structuredContent)).toContain(body);

      const ack = yield* Effect.promise(() =>
        client.callTool({ arguments: { ids: [id] }, name: "ack" })
      );

      expect(ack.structuredContent).toEqual({ acked: [id] });
      expect(arrived.state).toBe("acked");

      yield* Effect.promise(() => client.close());

      const log = server.lines.join("\n");

      for (const secret of [
        body,
        code,
        SIGNING_KEY,
        provider.saved?.[ACCESS_FIELD] ?? "missing",
        provider.saved?.[REFRESH_FIELD] ?? "missing",
        provider.verifier,
      ]) {
        expect(log).not.toContain(secret);
      }

      const lines = server.lines.map((line) =>
        Schema.decodeUnknownSync(LogLine)(line)
      );

      const calls = lines.filter((line) => line.event === "tool");

      expect(calls.map((line) => line.tool)).toEqual([
        "pending",
        "read",
        "ack",
      ]);

      expect(calls[1]?.ids).toEqual([id]);

      expect(lines.some((line) => line.event === "notify")).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 2 }, timeout: 120_000 }
);

it.live(
  "hosted matches fixed stdio except for the local conversation log",
  () =>
    Effect.gen(function* parity() {
      const server = yield* hosted([]);

      const provider = new MemoryProvider();

      yield* authorize(server.resourceUrl, provider, (clientId) =>
        server.grants.state.mintConsentCode("tester", 600, clientId)
      );

      const client = yield* connected(server.resourceUrl, provider);

      const overHttp = yield* Effect.promise(() => client.listTools());

      yield* Effect.promise(() => client.close());

      const fs = yield* FileSystem.FileSystem;

      const state = yield* fs.makeTempDirectoryScoped();

      const who = yield* people;

      const overStdio = yield* Effect.gen(function* overStdio() {
        yield* Directory.use((directory) =>
          directory.record("peer", who.peerDocument)
        );

        const mcp = yield* stdio("tester");

        return yield* mcp.request("tools/list", {});
      }).pipe(
        Effect.provide(
          harness(state, fakeMailbox([]).http, [], {
            secrets: seeded(who),
          }).pipe(Layer.provideMerge(socketLayer))
        )
      );

      const listed = yield* Schema.decodeUnknownEffect(Listed)(
        overStdio.result
      );

      expect(overHttp.tools).toEqual(
        listed.tools.filter(
          (tool) =>
            !Schema.is(Schema.Struct({ name: Schema.Literal("thread") }))(tool)
        )
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { timeout: 120_000 }
);
