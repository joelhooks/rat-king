import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Directory } from "@rat-king/ratking-client/directory";
import {
  ADMISSION_TRIES,
  QUEUE_TRIES,
  RatKing,
} from "@rat-king/ratking-client/ratking";
import {
  Arbitrary,
  Effect,
  FileSystem,
  Option,
  Predicate,
  Schema,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { expect } from "vitest";

import { document, identity } from "../../mailbox-client/test/identity.ts";
import { fakeMailbox, missingPeerResponse } from "./fake-mailbox.ts";
import { harness } from "./harness.ts";

const Status = Schema.Literals([400, 403, 409, 500, 503]);

const Reason = Schema.Literals(["Conflict", "LeaseMismatch"]);

it.live.prop(
  "a send the mailbox refuses is a typed NOT DELIVERED after retrying only a lease that moved under it, a send it cannot confirm parks as Queued after its queue tries, and an unknown name never reaches admission",
  [Arbitrary.schema(Status), Arbitrary.schema(Reason)],
  ([status, reason]) =>
    Effect.gen(function* loudFailure() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const submitted: string[] = [];

      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          const missing = missingPeerResponse(
            request,
            "did:web:nobody.agents.example.invalid"
          );

          if (missing !== undefined) {
            return HttpClientResponse.fromWeb(request, missing);
          }

          const isSend = request.url.endsWith("sh.mschf.ratking.mailbox.send");

          if (isSend && Predicate.isTagged(request.body, "Uint8Array")) {
            submitted.push(new TextDecoder().decode(request.body.body));
          }

          return HttpClientResponse.fromWeb(
            request,
            Response.json(
              { error: isSend ? reason : "MailboxUnavailable" },
              { status: isSend ? status : 503 }
            )
          );
        })
      );

      const peer = yield* identity("did:web:peer.agents.example.invalid");

      yield* Effect.gen(function* proof() {
        const directory = yield* Directory;
        const ratking = yield* RatKing;

        yield* directory.record("peer", yield* document(peer));

        yield* ratking.run(
          {
            alive: () => false,
            env: Option.some("tester"),
            pane: Option.none(),
            pid: 1,
            session: "test-session",
          },
          () => Effect.void
        );

        const unknown = yield* ratking
          .send("nobody", "hello")
          .pipe(Effect.flip);

        expect(unknown.code).toBe("UnknownName");
        expect(submitted).toEqual([]);

        const refused = yield* ratking.send("peer", "hello").pipe(Effect.flip);

        expect(refused.code).toBe(status < 500 ? "Rejected" : "Queued");

        const tries = {
          Conflict: status >= 500 ? QUEUE_TRIES : 1,
          LeaseMismatch: status >= 500 ? QUEUE_TRIES : ADMISSION_TRIES,
        }[reason];

        expect(submitted.length).toBe(tries);
        expect(new Set(submitted).size).toBe(1);
      }).pipe(Effect.provide(harness(state, http)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 20 }, timeout: 120_000 }
);

it.live.prop(
  "both unknown-recipient routes suggest nearby reserved names, roles and live desks",
  [Schema.Literals(["reserved", "role", "desk", "far"]), Schema.Boolean],
  ([kind, admission]) =>
    Effect.gen(function* typo() {
      const state = yield* FileSystem.FileSystem.use((fs) =>
        fs.makeTempDirectoryScoped()
      );

      const examples = {
        desk: ["project/deks", "project/desk"],
        far: ["zzzzzzzzzzzzzzzz", null],
        reserved: ["switchbaord", "switchboard"],
        role: ["build-reviwe", "build-review"],
      } as const;

      const [wrong, right] = examples[kind];
      const wrongDid = `did:web:${wrong.replace("/", ".")}.agents.example.invalid`;
      const deskDid = "did:web:project.desk.agents.example.invalid";

      const deskDocument = yield* Schema.decodeUnknownEffect(Schema.Json)(
        yield* document(yield* identity(deskDid))
      );

      const fake = fakeMailbox(
        "accept",
        [
          {
            name: "build-review",
            role: "Reviews builds",
            target: "project/desk",
          },
        ],
        {
          live: [
            {
              did: deskDid,
              document: deskDocument,
              name: "project/desk",
              status: "live",
            },
          ],
          missing: wrongDid,
          rejectAtAdmission: admission,
        }
      );

      yield* Effect.gen(function* proof() {
        if (admission) {
          const directory = yield* Directory;
          yield* directory.record(
            wrong,
            yield* document(yield* identity(wrongDid))
          );
        }

        const ratking = yield* RatKing;

        yield* ratking.run(
          {
            alive: () => false,
            env: Option.some("tester"),
            pane: Option.none(),
            pid: 1,
            session: "test-session",
          },
          () => Effect.void
        );

        const refusal = yield* ratking.send(wrong, "hello").pipe(Effect.flip);

        expect(refusal.code).toBe("UnknownName");

        if (right === null) {
          expect(refusal.reason).not.toContain("did you mean");
        } else {
          expect(refusal.reason).toContain(`did you mean ${right}?`);
        }

        expect(fake.requests).toHaveLength(admission ? 1 : 0);
      }).pipe(
        Effect.provide(
          harness(state, fake.http, [], {
            reserved: {
              switchboard: { did: "did:web:switchboard.example.invalid" },
            },
          })
        )
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 30 }, timeout: 120_000 }
);

it.live.prop(
  "both legacy 410 and retirement metadata refuse a send without queuing and name the successor",
  [Schema.Boolean],
  ([legacy]) =>
    Effect.gen(function* retiredPeer() {
      const state = yield* FileSystem.FileSystem.use((fs) =>
        fs.makeTempDirectoryScoped()
      );

      const did = "did:web:former-desk.agents.example.invalid";
      const successor = "current-desk";

      const fake = fakeMailbox("accept", [], {
        lookup: legacy
          ? {
              body: {
                error: "Retired",
                message: `current row is ${successor}`,
              },
              status: 410,
            }
          : {
              body: {
                document: yield* Schema.decodeUnknownEffect(Schema.Json)(
                  yield* document(yield* identity(did))
                ),
                retired: {
                  by: "did:web:operator.example.invalid",
                  did,
                  name: "former-desk",
                  retiredAt: "2026-01-01T00:00:00.000Z",
                  successor,
                },
              },
              status: 200,
            },
        missing: did,
      });

      yield* Effect.gen(function* proof() {
        const ratking = yield* RatKing;

        yield* ratking.run(
          {
            alive: () => false,
            env: Option.some("tester"),
            pane: Option.none(),
            pid: 1,
            session: "test-session",
          },
          () => Effect.void
        );

        const refusal = yield* ratking
          .send("former-desk", "hello")
          .pipe(Effect.flip);

        expect(refusal.code).toBe("Retired");
        expect(refusal.reason).toContain(successor);
        expect(fake.requests).toHaveLength(0);
      }).pipe(Effect.provide(harness(state, fake.http, [])));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 } }
);
