import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { DateTime, Effect, FileSystem, Schema, Sink, Stream } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import type { GithubBudget } from "../../../stacks/nest/ship-github-budget.ts";
import { preparedEvidence } from "../../../stacks/nest/ship-prepared-evidence.ts";
import { FleetError } from "../../../stacks/nest/stage-config.ts";

const number = Schema.Int.check(
  Schema.isBetween({ maximum: 10_000, minimum: 1 })
);

const sha = (n: number) => n.toString(16).padStart(40, "0");

const evidence = (directory: string, budget?: GithubBudget) =>
  preparedEvidence(
    "fixture/repository",
    [
      "--candidate-file",
      `${directory}/list`,
      "--artifact-helper",
      `${directory}/helper`,
    ],
    directory,
    budget
  );

const http = (
  respond: (
    request: Parameters<Parameters<typeof HttpClient.make>[0]>[0]
  ) => Response
) =>
  HttpClient.make((request) =>
    Effect.sync(() => HttpClientResponse.fromWeb(request, respond(request)))
  );

const withHttp = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  service: HttpClient.HttpClient
) => effect.pipe(Effect.provideService(HttpClient.HttpClient, service));

const ref = (hash: string) => ({
  object: { sha: hash, type: "commit" },
  ref: "refs/heads/main",
});

const workflow = (hash: string, id: number, result = "success") => ({
  workflow_runs: [
    {
      conclusion: result,
      event: "push",
      head_branch: "main",
      head_sha: hash,
      id,
      path: ".github/workflows/fence.yml",
      run_attempt: 1,
      status: "completed",
    },
  ],
});

const job = (hash: string) => ({
  conclusion: "success",
  head_sha: hash,
  name: "fence",
  status: "completed",
});

const reason = "Prepared ship evidence unavailable or malformed";

const stamp = (time: number) => DateTime.formatIso(DateTime.makeUnsafe(time));

const lists = (rows: string, pins: string) =>
  Effect.gen(function* readEligibility() {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    yield* fs.writeFileString(`${dir}/list`, rows);

    const spawner = ChildProcessSpawner.make((command) => {
      if (!ChildProcess.isStandardCommand(command)) {
        return Effect.die("Expected one helper command");
      }

      expect(command.args).toEqual(["--eligible"]);

      return Effect.succeed(
        ChildProcessSpawner.makeHandle({
          all: Stream.empty,
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          pid: ChildProcessSpawner.ProcessId(1),
          stderr: Stream.empty,
          stdin: Sink.drain,
          stdout: Stream.make(new TextEncoder().encode(pins)),
          unref: Effect.succeed(Effect.void),
        })
      );
    });

    return yield* evidence(dir).eligible.pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect.prop(
  "an empty candidate list never turns the helper's pins into ship candidates",
  [number],
  ([n]) =>
    Effect.gen(function* emptyCandidates() {
      expect(yield* lists("", `${sha(n)}\n`)).toEqual(new Set());
    })
);

it.effect.prop(
  "eligibility requires independent agreement between the candidate file and helper",
  [number],
  ([n]) =>
    Effect.gen(function* agreement() {
      const candidate = sha(n);
      expect(
        yield* lists(
          `${sha(n + 1)}\n${candidate}\n`,
          `${candidate}\n${sha(n + 2)}\n`
        )
      ).toEqual(new Set([candidate]));
    })
);

it.effect.prop(
  "a missing terminal newline leaves either eligibility listing unproven",
  [number, Schema.Boolean],
  ([n, helper]) =>
    Effect.gen(function* incompleteListing() {
      const line = sha(n);
      expect(
        yield* lists(
          helper ? `${line}\n` : line,
          helper ? line : `${line}\n`
        ).pipe(Effect.flip)
      ).toMatchObject({ reason });
    })
);

it.effect.prop(
  "duplicate witnesses fail the listing rather than being silently deduplicated",
  [number, Schema.Boolean],
  ([n, helper]) =>
    Effect.gen(function* duplicateListing() {
      const line = `${sha(n)}\n`;
      expect(
        yield* lists(
          helper ? line : line.repeat(2),
          helper ? line.repeat(2) : line
        ).pipe(Effect.flip)
      ).toMatchObject({ reason });
    })
);

it.effect.prop(
  "an abbreviated hash invalidates the whole listing, even alongside an agreed candidate",
  [number, Schema.Boolean],
  ([n, helper]) =>
    Effect.gen(function* abbreviatedHash() {
      const line = `${sha(n)}\n`;
      const mixed = `${line}${sha(n + 1).slice(-7)}\n`;
      expect(
        yield* lists(helper ? line : mixed, helper ? mixed : line).pipe(
          Effect.flip
        )
      ).toMatchObject({ reason });
    })
);

it.effect.prop(
  "a denied request budget stops before making an HTTP request or saving a charge",
  [number],
  ([n]) =>
    Effect.gen(function* exhaustedBudget() {
      const port = evidence(`/fixture/${n}`, {
        charge: () => false,
        save: Effect.die("No charge to save"),
      });

      expect(
        yield* withHttp(
          port.head,
          HttpClient.make(() => Effect.die("No request allowed"))
        ).pipe(Effect.flip)
      ).toMatchObject({ reason: "GitHubRateLimited" });
    })
);

it.effect.prop(
  "persisting a charge precedes the HTTP request; a failed save cannot spend it remotely",
  [number, Schema.Boolean],
  ([n, failSave]) =>
    Effect.gen(function* persistCharge() {
      const trace: string[] = [];

      const port = evidence(`/fixture/${n}`, {
        charge: () => {
          trace.push("charge");

          return true;
        },
        save: Effect.sync(() => {
          trace.push("save");
        }).pipe(
          Effect.andThen(
            failSave
              ? Effect.fail(new FleetError({ reason: "fixture save failed" }))
              : Effect.void
          )
        ),
      });

      const result = yield* withHttp(
        port.head,
        http(() => {
          trace.push("request");

          return Response.json(ref(sha(n)));
        })
      ).pipe(Effect.isSuccess);

      expect(result).toBe(!failSave);
      expect(trace).toEqual(
        failSave ? ["charge", "save"] : ["charge", "save", "request"]
      );
    })
);

it.effect.prop(
  "the GitHub evidence cap counts UTF-8 bytes including trailing JSON whitespace",
  [number],
  ([n]) =>
    Effect.gen(function* responseBound() {
      const hash = sha(n);
      const raw = JSON.stringify({ ...ref(hash), decoration: "🧪" });
      const size = new TextEncoder().encode(raw).length;
      const body = raw + " ".repeat(262_144 - size);

      const read = (text: string) =>
        withHttp(
          evidence(`/fixture/${n}`).head,
          http(() => new Response(text))
        );

      expect(yield* read(body)).toBe(hash);
      expect(yield* read(`${body} `).pipe(Effect.flip)).toMatchObject({
        reason: "Read-only evidence exceeded its byte limit",
      });
    }),
  { arbitrary: { runs: 12 } }
);

it.effect.prop(
  "a recently updated pending run remains overdue when it actually started thirty minutes ago",
  [number, Schema.Boolean],
  ([n, overdue]) =>
    Effect.gen(function* pendingAge() {
      const now = 1_800_000_000_000;
      yield* TestClock.setTime(now);
      const hash = sha(n);
      const response = workflow(hash, n);

      const rows = response.workflow_runs.map((run) => ({
        ...run,
        conclusion: null,
        run_started_at: stamp(now - 1_800_000 + (overdue ? 0 : n)),
        status: "in_progress",
        updated_at: stamp(now - n),
      }));

      const result = yield* withHttp(
        evidence(`/fixture/${n}`).fence(hash),
        http(() => Response.json({ workflow_runs: rows }))
      ).pipe(Effect.flip);

      expect(result.reason).toBe(
        overdue ? "ExactFencePendingOverdue" : "ExactFencePending"
      );
    })
);

it.effect.prop(
  "an unsolicited not-modified response cannot establish a prepared main tip",
  [number],
  ([n]) =>
    Effect.gen(function* unsolicited304() {
      const port = evidence(`/fixture/${n}`);
      expect(
        yield* withHttp(
          port.head,
          http(() => new Response(null, { status: 304 }))
        ).pipe(Effect.flip)
      ).toMatchObject({ reason });
    })
);

it.effect.prop(
  "GitHub rate-limit responses are distinguished from general authorization or service failures",
  [number, Schema.Literals([429, 403, 503]), Schema.Boolean],
  ([n, status, zero]) =>
    Effect.gen(function* budgetResponse() {
      const port = evidence(`/fixture/${n}`);

      const response = new Response(null, {
        headers: { "x-ratelimit-remaining": zero ? "0" : "8" },
        status,
      });

      expect(
        yield* withHttp(
          port.head,
          http(() => response)
        ).pipe(Effect.flip)
      ).toMatchObject({
        reason:
          status === 429 || (status === 403 && zero)
            ? "GitHubRateLimited"
            : reason,
      });
    })
);

it.effect.prop(
  "a new main tip replaces the cached witness and its conditional validator",
  [number],
  ([n]) =>
    Effect.gen(function* changingTip() {
      const port = evidence(`/fixture/${n}`);
      const validators: (string | undefined)[] = [];

      const service = http((request) => {
        validators.push(request.headers["if-none-match"]);

        switch (validators.length) {
          case 1: {
            return Response.json(ref(sha(n)), { headers: { etag: '"first"' } });
          }

          case 2: {
            return Response.json(ref(sha(n + 1)), {
              headers: { etag: '"second"' },
            });
          }

          default: {
            return new Response(null, { status: 304 });
          }
        }
      });

      const heads = yield* withHttp(
        Effect.all([port.head, port.head, port.head]),
        service
      );

      expect(heads).toEqual([sha(n), sha(n + 1), sha(n + 1)]);
      expect(validators).toEqual([undefined, '"first"', '"second"']);
    })
);

it.effect.prop(
  "a first-parent response for another commit cannot be cached under the requested SHA",
  [number],
  ([n]) =>
    Effect.gen(function* matchingCommit() {
      const port = evidence(`/fixture/${n}`);
      const hash = sha(n);
      expect(
        yield* withHttp(
          port.firstParent(hash),
          http(() =>
            Response.json({ parents: [{ sha: sha(n + 2) }], sha: sha(n + 1) })
          )
        ).pipe(Effect.flip)
      ).toMatchObject({ reason });
      expect(
        yield* withHttp(
          port.firstParent(hash),
          http(() =>
            Response.json({
              parents: [{ sha: sha(n + 3) }, { sha: sha(n + 4) }],
              sha: hash,
            })
          )
        )
      ).toBe(sha(n + 3));
    })
);

it.effect.prop(
  "a non-green workflow does not request its jobs or certify the candidate",
  [number, Schema.Literals(["cancelled", "failure", "skipped"])],
  ([n, conclusion]) =>
    Effect.gen(function* workflowVerdict() {
      const hash = sha(n);

      const service = http((request) => {
        expect(request.url).toContain("/workflows/fence.yml/runs?");

        return Response.json(workflow(hash, n, conclusion));
      });

      expect(
        yield* withHttp(evidence(`/fixture/${n}`).fence(hash), service)
      ).toBe(false);
    })
);

it.effect.prop(
  "two green same-name fence jobs are ambiguous even across separate pages",
  [number],
  ([n]) =>
    Effect.gen(function* duplicateFence() {
      const hash = sha(n);

      const service = http((request) =>
        request.url.includes("/workflows/")
          ? Response.json(workflow(hash, n))
          : Response.json(
              { jobs: [job(hash)] },
              request.url.endsWith("&page=2")
                ? undefined
                : {
                    headers: {
                      link: '<https://example.invalid/next>; rel="next"',
                    },
                  }
            )
      );

      expect(
        yield* withHttp(evidence(`/fixture/${n}`).fence(hash), service)
      ).toBe(false);
    })
);

it.effect.prop(
  "a sixth jobs page cannot qualify a fence even if a passing job appeared early",
  [number],
  ([n]) =>
    Effect.gen(function* jobsBudget() {
      const hash = sha(n);
      const pages: string[] = [];

      const service = http((request) => {
        if (request.url.includes("/workflows/")) {
          return Response.json(workflow(hash, n));
        }

        pages.push(request.url);

        return Response.json(
          { jobs: pages.length === 1 ? [job(hash)] : [] },
          { headers: { link: '<https://example.invalid/next>; rel="next"' } }
        );
      });

      expect(
        yield* withHttp(evidence(`/fixture/${n}`).fence(hash), service).pipe(
          Effect.flip
        )
      ).toMatchObject({ reason });
      expect(pages).toHaveLength(5);
    })
);
