import * as Cloudflare from "@alchemy.run/cloudflare";
import { localState, Stack } from "alchemy";
import { Config, Effect, FileSystem, Path } from "effect";

import { hostedBindings, hostedVars } from "../../apps/mailbox/src/bindings.ts";
import { prepareDeployment } from "../../packages/alchemy-nest/src/deployment-build.ts";
import { refuse } from "../../packages/alchemy-nest/src/files.ts";
import { assertFaux, externalFile, readIdentity } from "./inputs.ts";
import { projectWorker } from "./projection.ts";
import { replicaInputs } from "./replica.ts";

export const mailboxStack = (target: "preview" | "standby" | "rehearsal") =>
  Stack(
    target === "preview" ? "cf" : "cf-replica",
    { providers: Cloudflare.providers(), state: localState() },
    Effect.gen(function* preview() {
      yield* Effect.try({
        catch: () => refuse("Preview forbids gateway and sidecar inputs"),
        try: () => {
          assertFaux(process.env);
        },
      }).pipe(Effect.orDie);

      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const replica = target === "preview" ? undefined : yield* replicaInputs;

      const hostedDid =
        replica?.inputs.hosted.did ??
        (yield* Config.String("RAT_KING_REMOTE_DID"));

      const documents =
        replica === undefined
          ? yield* fs.readFileString(
              yield* externalFile(yield* Config.String("RAT_KING_DOCUMENTS"))
            )
          : JSON.stringify(replica.documents);

      const identity = replica?.identity ?? (yield* readIdentity(hostedDid));

      const prepared = yield* prepareDeployment(
        path.resolve(
          import.meta.dirname,
          {
            preview: "../../apps/mailbox/src/hosted-worker.ts",
            rehearsal: "../../apps/mailbox/src/replica-rehearsal.ts",
            standby: "../../apps/mailbox/src/replica-worker.ts",
          }[target]
        ),
        hostedBindings,
        {
          commit: yield* Config.String("RAT_KING_COMMIT"),
          documents,
          vars: hostedVars({
            bundleDocuments: true,
            dailyRequests: yield* Config.String(
              "RAT_KING_AGENT_DAILY_REQUESTS"
            ).pipe(Config.withDefault("")),
            documents,
            gatewayModel: "",
            gatewayUrl: "",
            hostedDid,
            model: "faux",
            noticeDesk: yield* Config.String("RAT_KING_AGENT_NOTICE_DESK").pipe(
              Config.withDefault("")
            ),
            serviceDid:
              replica?.inputs.service.did ??
              (yield* Config.String("RAT_KING_SERVICE_DID")),
            sidecar: false,
            threadAnswers: yield* Config.String(
              "RAT_KING_AGENT_THREAD_ANSWERS"
            ).pipe(Config.withDefault("3")),
            threadWindowMs: yield* Config.String(
              "RAT_KING_AGENT_THREAD_WINDOW_MS"
            ).pipe(Config.withDefault("600000")),
            unsettledMs: yield* Config.String(
              "RAT_KING_AGENT_UNSETTLED_MS"
            ).pipe(Config.withDefault("900000")),
            wakeSince: yield* Config.String("RAT_KING_AGENT_WAKE_SINCE").pipe(
              Config.withDefault("")
            ),
          }),
          version: yield* Config.String("RAT_KING_VERSION"),
        }
      );

      const props = projectWorker(hostedBindings, prepared, identity);

      const bucket =
        target === "preview"
          ? undefined
          : yield* Cloudflare.R2.Bucket("snapshots", {
              name: "rat-king-replica-snapshots",
            });

      const worker =
        bucket === undefined
          ? yield* Cloudflare.Worker("mailbox", props)
          : yield* Cloudflare.Worker("mailbox", {
              ...props,
              crons: target === "standby" ? ["* * * * *"] : [],
              env: { ...props.env, REPLICA: bucket },
              name: "rat-king-mailbox-replica",
            });

      return {
        commit: prepared.commit,
        version: prepared.version,
        workerUrl: worker.url,
      };
    }).pipe(Effect.orDie)
  );
