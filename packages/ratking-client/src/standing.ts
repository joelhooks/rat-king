import * as GetStanding from "@rat-king/lexicon/identity.getStanding";
import * as Deadline from "@rat-king/mailbox-client/deadline";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ServiceIssuer, Settings } from "./config.ts";
import { issuerCaller, IssuerError } from "./issuer.ts";
import { AgentName, canonicalName, didFor } from "./name.ts";
import { SecretStore } from "./secrets.ts";

export interface NameStanding {
  readonly did: string;
  readonly name: string;
  readonly observedAt: string | null;
  readonly status: GetStanding.OutputValue["status"];
}

const refuse = (reason: string) => new IssuerError({ reason });

export const nameStanding = Effect.fn("RatKing.nameStanding")(
  function* nameStanding(requested: string) {
    const settings = yield* Settings;
    const store = yield* SecretStore;
    const http = yield* HttpClient.HttpClient;
    const name = canonicalName(settings.reserved, requested);

    if (!Schema.is(AgentName)(name)) {
      return yield* refuse(`${requested} is not a valid Rat King name`);
    }

    const service = settings.issuer.pipe(
      Option.filter(Schema.is(ServiceIssuer)),
      Option.getOrUndefined
    );

    if (service === undefined) {
      return yield* refuse(
        "Standing needs a service issuer in this host's Rat King config"
      );
    }

    const did = didFor(settings.didTemplate, settings.reserved, name);

    const body = yield* issuerCaller({ http, settings, store })(service, {
      input: undefined,
      method: "GET",
      nsid: GetStanding.Method.nsid,
      params: { did },
    });

    const answer = yield* Schema.decodeUnknownEffect(GetStanding.Output)(
      body
    ).pipe(
      Effect.mapError(() => refuse("Issuer answered an invalid standing"))
    );

    if (answer.did !== did) {
      return yield* refuse(`Issuer answered for ${answer.did}, not ${did}`);
    }

    return {
      did,
      name,
      observedAt: answer.observedAt ?? null,
      status: answer.status,
    } satisfies NameStanding;
  },
  Deadline.timeoutOrElse({
    duration: "10 seconds",
    orElse: () =>
      Effect.fail(refuse("The issuer did not answer within 10 seconds")),
  })
);
