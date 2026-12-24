import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import * as ListNames from "@rat-king/lexicon/identity.listNames";
import { Directory } from "@rat-king/ratking-client/directory";
import { didFor } from "@rat-king/ratking-client/name";
import { RatKing, ReaderState } from "@rat-king/ratking-client/ratking";
import {
  Arbitrary,
  Deferred,
  Effect,
  FileSystem,
  Layer,
  Option,
  Schema,
} from "effect";
import { expect } from "vitest";

import { document, identity } from "../../mailbox-client/test/identity.ts";
import { runAction } from "../src/tool.ts";
import { fakeMailbox, quietSocket } from "./fake-mailbox.ts";
import { harness } from "./harness.ts";

const Typo = Schema.Literals(["project/desx", "project/dek", "project/deskx"]);

it.live.prop(
  "directory suggestions survive real send, ask and recalled-reply errors; list preserves directory prefix matches alongside roles, list-cwd stays bounded without DIDs, and all: true shows DIDs",
  [Arbitrary.schema(Typo)],
  ([typo]) =>
    Effect.gen(function* directoryProof() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();

      const peer = yield* identity("did:web:peer.example.invalid");
      const peerDoc = yield* document(peer);

      const wireDoc = yield* Schema.decodeEffect(
        Schema.fromJsonString(Schema.Json)
      )(JSON.stringify(peerDoc));

      const { http } = fakeMailbox(
        "reject",
        [{ name: "proj", role: "Project desk", target: "project/desk" }],
        {
          live: [
            {
              did: peer.did,
              document: wireDoc,
              name: "project/desk",
              status: "live",
            },
          ],
          missing: didFor("did:web:{agent}.agents.example.invalid", {}, typo),
        }
      );

      yield* Effect.gen(function* proof() {
        const directory = yield* Directory;
        const ratking = yield* RatKing;
        const absent = yield* directory.resolve("unrelated").pipe(Effect.flip);

        expect(absent.reason).not.toContain("did you mean");
        yield* directory.record("project/desk", peerDoc);
        const live = yield* Deferred.make<boolean>();

        yield* ratking.run(
          {
            alive: () => false,
            env: Option.some("tester"),
            onState: (reader) => {
              if (ReaderState.$is("Live")(reader)) {
                Deferred.doneUnsafe(live, Effect.succeed(true));
              }
            },
            pane: Option.none(),
            pid: 1,
            session: "directory-proof",
          },
          () => Effect.void
        );
        yield* Deferred.await(live);
        const error = yield* directory.resolve(typo).pipe(Effect.flip);
        expect(error.suggestions).toEqual(["project/desk"]);

        const reserved = yield* directory
          .resolve("reserved/desx")
          .pipe(Effect.flip);

        expect(reserved.suggestions).toEqual(["reserved/desk"]);

        for (const action of ["send", "ask", "reply"] as const) {
          const result = yield* runAction("ratking", 1000, {
            action,
            message: "hello",
            replyTo: "recalled-message",
            to: typo,
          });

          expect(result.isError).toBe(true);
          expect(result.text).toContain("did you mean project/desk?");
          expect(result.text).toContain("UnknownName");
        }

        const roles = yield* runAction("ratking", 1000, { action: "list" });

        expect(roles.text).toContain(
          "- proj (row project/desk) · Project desk"
        );
        expect(roles.text).not.toContain("did:");
        expect(roles.text).toContain("- project/desk");

        const prefix = yield* runAction("ratking", 1000, {
          action: "list",
          match: "project/",
        });

        expect(prefix.text).toContain("- project/desk");
        expect(prefix.text).not.toContain("did:");
        expect(prefix.text).not.toContain("- reserved/desk");

        for (const include of [false, true]) {
          const name = "reserved/desk";

          const row = {
            did: peer.did,
            document: wireDoc,
            name,
            status: "live",
          };

          const lookup = yield* runAction("ratking", 1000, {
            action: "list",
            match: name,
          }).pipe(
            Effect.provideService(
              RatKing,
              RatKing.of({
                ...ratking,
                directory: () =>
                  Schema.decodeUnknownEffect(ListNames.Output)({
                    names: include ? [row] : [],
                  }).pipe(Effect.orDie),
                list: Effect.die("matched names must not need a broad scan"),
              })
            )
          );

          expect(lookup.text.split(`- ${name}`)).toHaveLength(2);
          expect(lookup.text).toContain(
            `(alias team) · reserved · ${include ? "live" : "non-retired"}`
          );
          expect(lookup.text).not.toContain("did:");
        }

        for (const match of ["fresh/", `fresh/${typo}`]) {
          const name = `fresh/${typo}`;

          const search = yield* runAction("ratking", 1000, {
            action: "list",
            match,
          }).pipe(
            Effect.provideService(
              RatKing,
              RatKing.of({
                ...ratking,
                directory: (request) =>
                  Effect.gen(function* searchPage() {
                    expect(request.match).toBe(match);
                    expect(request.all).toBe(true);

                    const row = { did: peer.did, document: wireDoc, name };

                    return yield* Schema.decodeUnknownEffect(ListNames.Output)(
                      request.cursor === undefined
                        ? {
                            cursor: "next",
                            names: [
                              {
                                ...row,
                                name: `${name}-old`,
                                status: "retired",
                              },
                            ],
                          }
                        : { names: [{ ...row, status: "live" }] }
                    ).pipe(Effect.orDie);
                  }),
              })
            )
          );

          expect(search.text).toContain(`- ${name} · live`);
          expect(search.text).not.toContain(`${name}-old`);
          expect(search.text).not.toContain("did:");
          expect(search.text).toContain("Retired hidden");
          expect(search.text).toContain("all: true");
        }

        const cwd = yield* runAction("ratking", 1000, { action: "list-cwd" });
        expect(cwd.text).not.toContain("did:");
        expect(cwd.text).toContain("- project/desk");

        const filtered = yield* runAction("ratking", 1000, {
          action: "list",
          match: "absent/",
        });

        expect(filtered.text).not.toContain("- proj");

        const all = yield* runAction("ratking", 1000, {
          action: "list",
          all: true,
        });

        expect(all.text).toContain("did:web:peer.example.invalid");
      }).pipe(
        Effect.provide(
          harness(state, http, [], {
            reserved: { "reserved/desk": { aliases: ["team"], did: peer.did } },
          }).pipe(Layer.provideMerge(quietSocket))
        )
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 3 }, timeout: 30_000 }
);
