import { it } from "@effect/vitest";
import { Schema } from "effect";
import { expect } from "vitest";

import { emptySnapshot } from "../viewer/feed.ts";
import { internalError, route } from "../viewer/http.ts";

const revision = Schema.Int.check(
  Schema.isBetween({ maximum: 100_000, minimum: 1 })
);

const login = "fixture-reader";

const options = {
  loginHeaders: [login],
  logins: new Set([login]),
  method: "GET",
  snapshot: () => ({ ...emptySnapshot, status: "live" as const }),
};

const unreachable = (): never => {
  throw new Error("unexpected snapshot read");
};

it.prop(
  "viewer permits reads only and rejects writes without touching the snapshot",
  [
    Schema.Literals(["POST", "HEAD", "DELETE", "PUT"]),
    Schema.Literals(["/", "/healthz", "/snapshot"]),
  ],
  ([method, target]) => {
    expect(
      route({ ...options, method, snapshot: unreachable, target })
    ).toMatchObject({ body: "Method not allowed\n", status: 405 });
  }
);

it.prop(
  "a matching snapshot revision is a bodyless 204, not another HTML response",
  [revision],
  ([n]) => {
    const snapshot = () => ({ ...emptySnapshot, revision: n });
    expect(
      route({ ...options, snapshot, target: `/snapshot?revision=${n}` })
    ).toMatchObject({ body: "", status: 204 });
  }
);

it.prop(
  "a different revision receives only the snapshot fragment",
  [revision],
  ([n]) => {
    const snapshot = () => ({ ...emptySnapshot, revision: n });

    const reply = route({
      ...options,
      snapshot,
      target: `/snapshot?revision=${n + 1}`,
    });

    expect(reply).toMatchObject({
      headers: { "content-type": "text/html; charset=utf-8" },
      status: 200,
    });
    expect(reply.body.toLowerCase()).not.toContain("<!doctype");
    expect(reply.body).toContain(`data-revision="${n}"`);
  }
);

it.prop(
  "static assets are served with their MIME types without reading the private feed",
  [revision, Schema.Boolean],
  ([n, js]) => {
    const asset = js ? "js" : "css";

    const reply = route({
      ...options,
      snapshot: unreachable,
      target: `/viewer.${asset}?version=${n}`,
    });

    expect(reply).toMatchObject({
      headers: {
        "content-type": js
          ? "text/javascript; charset=utf-8"
          : "text/css; charset=utf-8",
      },
      status: 200,
    });
    expect(reply.body.length).toBeGreaterThan(0);
  }
);

it.prop(
  "an unmatched path cannot accidentally render the viewer or probe the snapshot",
  [revision],
  ([n]) => {
    expect(
      route({
        ...options,
        snapshot: unreachable,
        target: `/snapshot/${n}?revision=${n}`,
      })
    ).toMatchObject({ body: "Not found\n", status: 404 });
  }
);

it.prop(
  "the root always renders the outer HTML shell, independent of a revision query",
  [revision],
  ([n]) => {
    const snapshot = () => ({ ...emptySnapshot, revision: n });
    const reply = route({ ...options, snapshot, target: `/?revision=${n}` });
    expect(reply.status).toBe(200);
    expect(reply.body.toLowerCase()).toContain("<!doctype html>");
  }
);

it.prop(
  "successful documents, known errors and generic failures retain frame and referrer restrictions",
  [Schema.Literals(["/", "/viewer.js", "/missing", "/healthz"])],
  ([target]) => {
    for (const response of [route({ ...options, target }), internalError()]) {
      expect(response.headers["content-security-policy"]).toContain(
        "frame-ancestors 'none'"
      );
      expect(response.headers["referrer-policy"]).toBe("no-referrer");
    }
  }
);
