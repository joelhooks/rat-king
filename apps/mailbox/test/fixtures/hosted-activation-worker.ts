import type { HostedBindings } from "@rat-king/agent-runtime/hosted";
import { Journal } from "@rat-king/agent-runtime/mailbox-loop";
/* oxlint-disable typescript/promise-function-async -- Direct workerd RPC returns a Promise. */
import * as Defs from "@rat-king/lexicon/defs";
import { Clock, Effect, Schema } from "effect";
import { flow } from "effect/Function";
import { HttpClient } from "effect/http";

import {
  Identity,
  importSigning,
} from "../../../../packages/mailbox-client/src/identity.ts";
import {
  ownIdentity,
  prepare,
} from "../../../../packages/mailbox-client/src/prepare.ts";
import { document } from "../../../../packages/mailbox-client/test/identity.ts";
import { agentMailbox } from "../../src/agent-mailbox.ts";
import type { Bindings } from "../../src/bindings.ts";
import { Agent as ProductionAgent } from "../../src/hosted-worker.ts";
import { TestFailure } from "../celld.ts";
import type { Mailbox } from "./hosted-activation-mailbox.ts";

export { AuthTokens, Issuer } from "../../src/hosted-worker.ts";

const first = "did:web:one.example.invalid";

const second = "did:web:two.example.invalid";

export { Mailbox } from "./hosted-activation-mailbox.ts";

export class Agent extends ProductionAgent {
  constructor(ctx: DurableObjectState, env: Bindings & HostedBindings) {
    const { AGENT_WAKE_SINCE: cutoff, ...rest } = env;
    super(
      ctx,
      ctx.id.name === "missing" || cutoff === undefined
        ? rest
        : {
            ...rest,
            AGENT_WAKE_SINCE:
              ctx.id.name === "invalid" ? "2020-02-31T00:00:00Z" : cutoff,
          }
    );
  }

  override alarm() {
    return this.ctx.storage.sync();
  }

  tick() {
    return super.alarm();
  }

  makeDue() {
    this.ctx.storage.sql.exec(
      "UPDATE agent_loop_meta SET value='0' WHERE key='next_drain_at'"
    );
  }

  due() {
    return this.ctx.storage.getAlarm();
  }

  deadline() {
    const [row] = this.ctx.storage.sql.exec(
      "SELECT value FROM agent_loop_meta WHERE key='next_drain_at'"
    );

    return Number(row?.value);
  }
}

interface Fixture extends Bindings {
  readonly PHASE: string;
  readonly AGENT_IDENTITIES_CREDENTIAL: string;
  readonly AGENT: DurableObjectNamespace<Agent>;
  readonly MAILBOX: DurableObjectNamespace<Mailbox>;
}

const assert = (condition: boolean, message: string) =>
  condition ? Effect.void : Effect.fail(new TestFailure({ message }));

export default {
  test: flow(
    Effect.fn("Test.hostedActivation")(function* hostedActivation(
      ...[, env]: readonly [controller: unknown, env: Fixture]
    ) {
      for (const name of ["missing", "invalid"]) {
        const disabled = env.AGENT.getByName(name);
        yield* Effect.tryPromise(() => disabled.wake()).pipe(Effect.flip);
        yield* Effect.promise(() => disabled.tick());
        yield* assert(
          (yield* Effect.promise(() => disabled.due())) === null,
          "Disabled agent armed an alarm"
        );
      }

      const [recipient, sender] = yield* Schema.decodeEffect(
        Schema.fromJsonString(Schema.Tuple([Identity, Identity]))
      )(env.AGENT_IDENTITIES_CREDENTIAL);

      const agent = env.AGENT.getByName(first);
      const peer = env.AGENT.getByName(second);
      const mailbox = env.MAILBOX.getByName(first);

      if (env.PHASE === "seed") {
        const mail = yield* prepare({
          endpoint: "https://mail.example.invalid",
          own: yield* ownIdentity(sender),
          peers: [yield* document(recipient)],
          serviceDid: env.SERVICE_DID,
        }).pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("No outbound HTTP"))
          )
        );

        const signing = yield* importSigning(sender);
        yield* Effect.scoped(
          Effect.gen(function* sendBatch() {
            const client = yield* agentMailbox(env, second, signing);

            const replyTo = yield* Schema.decodeUnknownEffect(Defs.MessageRef)({
              messageId: "3m7x2ka4xv22a",
              senderDid: first,
            });

            for (let index = 0; index < 12; index += 1) {
              yield* client.send(
                yield* mail.seal(first, `request ${index}`, {
                  encrypt: true,
                  replyTo,
                })
              );
            }
          })
        );
        yield* assert(
          (yield* Effect.promise(() => mailbox.wakeEvidence())).length === 11,
          "Lost wake evidence retried or changed admission"
        );
        yield* Effect.promise(() => mailbox.backdateAdmission());
        const start = yield* Clock.currentTimeMillis;
        yield* Effect.promise(() => agent.tick());
        const batch = yield* Effect.promise(() => agent.evidence());
        const deadline = yield* Effect.promise(() => agent.deadline());
        yield* assert(
          batch.journal.length === 10 &&
            batch.submissions.length === 9 &&
            batch.journal.some(
              (row) =>
                row.value ===
                JSON.stringify(
                  Journal.cases.skipped.make({ reason: "before-activation" })
                )
            ),
          `Wrong first batch: ${batch.journal.length} rows, ${batch.submissions.length} submissions, ${JSON.stringify(batch.diagnostic)}`
        );
        yield* assert(
          deadline >= start + 60_000 &&
            (yield* Effect.promise(() => agent.due())) === deadline,
          "No delayed continuation"
        );

        yield* Effect.scoped(
          Effect.gen(function* interruptDelivery() {
            const client = yield* agentMailbox(
              env,
              first,
              yield* importSigning(recipient)
            );

            const pending = yield* client.pending();
            const last = pending.at(-1);

            if (!last || pending.length !== 3) {
              return yield* new TestFailure({
                message: "Expected old mail and two fresh questions",
              });
            }

            const { messageId, senderDid } = last.envelope.aad;

            return yield* client.inject(
              yield* Schema.decodeEffect(Defs.MessageRef)({
                messageId,
                senderDid,
              })
            );
          })
        );

        return yield* Effect.void;
      }

      const deadline = yield* Effect.promise(() => agent.deadline());
      yield* assert(
        deadline > (yield* Clock.currentTimeMillis),
        "Restart lost the rate limit"
      );
      yield* Effect.promise(() => agent.wake());
      yield* Effect.promise(() => agent.tick());
      yield* assert(
        (yield* Effect.promise(() => agent.evidence())).submissions.length ===
          9 && (yield* Effect.promise(() => agent.due())) === deadline,
        "Early wake bypassed durable rate"
      );
      yield* Effect.promise(() => agent.makeDue());
      yield* Effect.promise(() => agent.tick());
      const done = yield* Effect.promise(() => agent.evidence());
      yield* assert(
        (yield* Effect.promise(() => mailbox.redeliveries())) === 1,
        "Restart did not redeliver the injected question"
      );
      yield* assert(
        done.submissions.length === 11 &&
          done.journal.length === 12 &&
          (yield* Effect.promise(() => agent.due())) === null,
        `Continuation did not finish remaining mail after redelivery: ${JSON.stringify(done.diagnostic)}`
      );

      const readable = yield* Effect.scoped(
        Effect.gen(function* list() {
          const client = yield* agentMailbox(
            env,
            first,
            yield* importSigning(recipient)
          );

          return yield* client.pending();
        })
      );

      yield* assert(
        readable.length === 1 &&
          readable[0]?.admittedAt === "2019-12-31T23:59:59.999Z",
        "Old mail was settled or removed"
      );
      yield* Effect.promise(() => peer.tick());
      const replies = yield* Effect.promise(() => peer.evidence());
      yield* assert(
        replies.submissions.length === 0 &&
          replies.journal.length === 10 &&
          replies.journal.every(
            (row) =>
              row.value ===
              JSON.stringify(
                Journal.cases.skipped.make({ reason: "auto-reply" })
              )
          ) &&
          (yield* Effect.promise(() => agent.due())) === null,
        "The peer answered an automated reply"
      );

      yield* Effect.promise(() => mailbox.breakSnapshot());
      yield* Effect.promise(() => agent.makeDue());
      yield* Effect.promise(() => agent.tick());
      const partial = yield* Effect.promise(() => agent.evidence());

      yield* assert(
        partial.diagnostic[0]?.value === "list" &&
          partial.drain[0]?.value === "failed" &&
          partial.submissions.length === done.submissions.length &&
          (yield* Effect.promise(() => agent.due())) !== null,
        "Incomplete snapshot was treated as authoritative"
      );

      return yield* Effect.void;
    }),
    Effect.scoped,
    Effect.runPromise
  ),
};
