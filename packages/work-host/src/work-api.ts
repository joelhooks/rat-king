import { Api } from "@alchemy.run/domain";
import { Work } from "@rat-king/work-domain";
import { Effect, Redacted } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";

export class WorkApi extends Api(
  "WorkApi",
  {
    commands: [
      "AcquireScope",
      "RenewScope",
      "ReleaseScope",
      "AllocateWorkspace",
      "MarkHarvested",
      "MarkTranscriptRescued",
      "RetireWorkspace",
      "FlagOrphaned",
      "RecordPrDisposition",
    ],
    model: Work,
    queries: ["OrphanedWorkspaces", "UntriagedPrs"],
    views: ["ActiveScopes"],
  },
  {
    description:
      "Authenticated operator and worker coordination API over ScopeLock, WorkspaceReceipt, and PrDisposition.",
  }
) {}

export const workClientHttp = (url: string, token: Redacted.Redacted) =>
  Effect.gen(function* buildAuthorizedWorkClient() {
    const base = yield* HttpClient.HttpClient;

    const authorized = base.pipe(
      HttpClient.mapRequest(
        HttpClientRequest.bearerToken(Redacted.value(token))
      )
    );

    return yield* WorkApi.clientHttp(url).pipe(
      Effect.provideService(HttpClient.HttpClient, authorized)
    );
  });
