import { Credentials } from "@alchemy.run/cloudflare/Credentials";
import { Config, Effect, flow, Redacted, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";

export class DrillError extends Schema.TaggedError<DrillError>()("DrillError", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason;
  }
}

export const stop = (reason: string) => new DrillError({ reason });

export const demand = (holds: boolean, reason: string) =>
  holds ? Effect.void : Effect.fail(stop(reason));

export const worker = "rat-king-mailbox-replica";

export const bucket = "rat-king-replica-snapshots";

const Account = Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/iu));

const Subdomain = Schema.Struct({
  subdomain: Schema.String.check(Schema.isPattern(/^[a-z0-9-]+$/u)),
});

const Schedules = Schema.Struct({
  schedules: Schema.Array(Schema.Struct({ cron: Schema.String })),
});

const Listing = Schema.Array(Schema.Struct({ key: Schema.String }));

const Written = Schema.Struct({ key: Schema.String });

const parse = <A>(schema: Schema.Decoder<A>) =>
  flow(
    Schema.decodeUnknownEffect(Schema.fromJsonString(schema)),
    Effect.mapError(() => stop("Unexpected Cloudflare answer"))
  );

const envelope = <A>(result: Schema.Decoder<A>) =>
  flow(
    parse(Schema.Struct({ result, success: Schema.Literal(true) })),
    Effect.map((answer) => answer.result)
  );

export const connect = Effect.gen(function* connect() {
  const client = yield* HttpClient.HttpClient;

  const account = yield* Config.String("CLOUDFLARE_ACCOUNT_ID").pipe(
    Effect.flatMap(Schema.decodeEffect(Account)),
    Effect.mapError(() => stop("Inject CLOUDFLARE_ACCOUNT_ID"))
  );

  const credentials = yield* yield* Credentials;

  if (credentials.type !== "apiToken") {
    return yield* stop("Inject a scoped Cloudflare API token");
  }

  const root = "https://api.cloudflare.com/client/v4";
  const base = `${root}/accounts/${account}`;
  const objects = `${base}/r2/buckets/${bucket}/objects`;

  const locate = (key: string) =>
    `${objects}/${key.split("/").map(encodeURIComponent).join("/")}`;

  const exchange = (request: HttpClientRequest.HttpClientRequest) =>
    client.execute(request).pipe(
      Effect.flatMap((response) =>
        response.text.pipe(
          Effect.map((text) => ({ status: response.status, text }))
        )
      ),
      Effect.timeout("20 seconds"),
      Effect.mapError(() => stop("Cloudflare transport failed"))
    );

  const call = (request: HttpClientRequest.HttpClientRequest) =>
    request.pipe(
      HttpClientRequest.bearerToken(Redacted.value(credentials.apiToken)),
      exchange,
      Effect.flatMap(({ status, text }) =>
        status >= 200 && status < 300
          ? Effect.succeed(text)
          : Effect.fail(stop(`Cloudflare HTTP ${status}`))
      )
    );

  const site = Effect.fn("Drill.site")(function* site(path: string) {
    const { subdomain } = yield* call(
      HttpClientRequest.get(`${base}/workers/subdomain`)
    ).pipe(Effect.flatMap(envelope(Subdomain)));

    return yield* exchange(
      HttpClientRequest.get(`https://${worker}.${subdomain}.workers.dev${path}`)
    );
  });

  const graph = Effect.fn("Drill.graph")(function* graph<A>(
    fields: string,
    schema: Schema.Decoder<A>
  ) {
    const query = `query{viewer{accounts(filter:{accountTag:"${account}"}){${fields}}}}`;

    const answer = yield* call(
      HttpClientRequest.post(`${root}/graphql`).pipe(
        HttpClientRequest.bodyJsonUnsafe({ query })
      )
    ).pipe(
      Effect.flatMap(
        parse(
          Schema.Struct({
            data: Schema.Struct({
              viewer: Schema.Struct({ accounts: Schema.Array(schema) }),
            }),
          })
        )
      )
    );

    const [found] = answer.data.viewer.accounts;

    if (found === undefined) {
      return yield* stop("Analytics account missing");
    }

    return found;
  });

  return {
    get: (key: string) => call(HttpClientRequest.get(locate(key))),
    graph,
    list: (prefix: string) =>
      call(
        HttpClientRequest.get(`${objects}?prefix=${encodeURIComponent(prefix)}`)
      ).pipe(
        Effect.flatMap(envelope(Listing)),
        Effect.map((rows) => rows.map((row) => row.key))
      ),
    put: (key: string, text: string) =>
      call(
        HttpClientRequest.put(locate(key)).pipe(
          HttpClientRequest.bodyText(text, "application/octet-stream")
        )
      ).pipe(
        Effect.flatMap(envelope(Written)),
        Effect.flatMap((written) =>
          demand(written.key === key, "Write not acknowledged")
        )
      ),
    remove: (key: string) => call(HttpClientRequest.delete(locate(key))),
    schedules: call(
      HttpClientRequest.get(`${base}/workers/scripts/${worker}/schedules`)
    ).pipe(
      Effect.flatMap(envelope(Schedules)),
      Effect.map((answer) => answer.schedules.map((job) => job.cron))
    ),
    site,
  };
});

export type Cloud = Effect.Success<typeof connect>;
