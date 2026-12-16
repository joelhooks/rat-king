import { it } from "@effect/vitest";
import { Arbitrary, DateTime, Effect, Match, Option, Schema } from "effect";
import { expect } from "vitest";

import { AgentName } from "../../packages/ratking-client/src/name.ts";
import { findSecret } from "../../packages/ratking-client/src/secret-guard.ts";
import {
  EXCERPT_LIMIT,
  formatPacific,
  hookMail,
  SUMMARY_LIMIT,
  withholdLeaks,
} from "../../stacks/nest/hook-alert.ts";
import {
  HookRoute,
  HookSettings,
  Severity,
} from "../../stacks/nest/hook-config.ts";
import type {
  HookRouteValue,
  SeverityValue,
} from "../../stacks/nest/hook-config.ts";

const waking = (severity: SeverityValue) =>
  severity === "critical" || severity === "high";

const Word = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9-]{0,23}$/u)
);

const Action = Schema.Literals(["Open", "Closed"]);

const alertOf = (payload: Schema.Json, receivedAt = 1_766_000_000_000) => ({
  id: "b".repeat(64),
  payload,
  receivedAt,
});

const routeOf = (
  route: Omit<HookRouteValue, "severity">,
  severity: HookRouteValue["severity"]
): HookRouteValue => (severity === undefined ? route : { ...route, severity });

it.prop(
  "recipients come from the route even when the body names someone else",
  {
    intruder: Arbitrary.schema(AgentName),
    payload: Arbitrary.schema(Schema.Json),
    route: Arbitrary.schema(HookRoute),
  },
  ({ intruder, payload, route }) => {
    const hostile = {
      action: "Open",
      cc: [intruder],
      event: { to: intruder },
      payload,
      recipient: intruder,
      to: intruder,
    };

    for (const body of [payload, hostile]) {
      const mail = hookMail(route, alertOf(body));
      expect(mail.to).toBe(route.to);
      expect(mail.cc).toEqual(route.cc ?? []);
    }
  }
);

it.prop(
  "a configured monitor severity decides the wake, over labels, payload severity and default",
  {
    action: Arbitrary.schema(Action),
    chosen: Arbitrary.schema(Severity),
    label: Arbitrary.schema(Word),
    monitor: Arbitrary.schema(Word),
    nested: Arbitrary.schema(Schema.Boolean),
    route: Arbitrary.schema(HookRoute),
  },
  ({ action, chosen, label, monitor, nested, route }) => {
    const opposite = waking(chosen) ? "info" : "critical";
    const fields = { labels: [label], monitorID: monitor, severity: opposite };

    const mail = hookMail(
      routeOf(route, {
        default: opposite,
        labels: { [label]: opposite },
        monitors: { [monitor]: chosen },
      }),
      alertOf(nested ? { action, event: fields } : { action, ...fields })
    );

    expect(mail.wake).toBe(action === "Open" && waking(chosen));
  }
);

it.prop(
  "without a monitor match the highest mapped label decides, then payload severity, then the default",
  {
    action: Arbitrary.schema(Action),
    declared: Arbitrary.schema(Schema.optionalKey(Severity)),
    fallback: Arbitrary.schema(Schema.optionalKey(Severity)),
    labels: Arbitrary.schema(
      Schema.Array(Schema.Struct({ name: Word, severity: Severity })).check(
        Schema.isMaxLength(4)
      )
    ),
    route: Arbitrary.schema(HookRoute),
  },
  ({ action, declared, fallback, labels, route }) => {
    const mapped = Object.fromEntries(
      labels.map(({ name, severity }) => [name, severity])
    );

    const event = { labels: Object.keys(mapped), monitorID: "unmapped" };

    if (declared !== undefined) {
      Object.assign(event, { severity: declared.toUpperCase() });
    }

    const payload = { action, event };

    const mapping = { labels: mapped };

    if (fallback !== undefined) {
      Object.assign(mapping, { default: fallback });
    }

    const values = Object.values(mapped);

    const expected =
      values.length > 0
        ? values.some(waking)
        : waking(declared ?? fallback ?? "warn");

    const mail = hookMail(routeOf(route, mapping), alertOf(payload));
    expect(mail.wake).toBe(action === "Open" && expected);
  }
);

it.prop(
  "a payload that is not an Axiom notification still mails, quietly, with a capped excerpt",
  {
    payload: Arbitrary.schema(Schema.Json),
    route: Arbitrary.schema(HookRoute),
  },
  ({ payload, route }) => {
    const unknown = { notAxiom: payload, padding: "x".repeat(EXCERPT_LIMIT) };
    const mail = hookMail(route, alertOf(unknown));

    expect(mail.wake).toBe(false);
    expect(mail.summary).toContain("unrecognized alert payload");
    expect(mail.body).toContain(
      JSON.stringify(unknown, null, 2).slice(0, EXCERPT_LIMIT)
    );
    expect(mail.body.length).toBeLessThan(EXCERPT_LIMIT + 400);
  }
);

it.prop(
  "the summary names the monitor, state, value and Axiom's time in Pacific, in one bounded line",
  {
    action: Arbitrary.schema(Action),
    name: Arbitrary.schema(Word),
    route: Arbitrary.schema(HookRoute),
    seconds: Arbitrary.schema(
      Schema.Int.check(
        Schema.isBetween({ maximum: 4_102_444_800, minimum: 946_684_800 })
      )
    ),
    value: Arbitrary.schema(Schema.Int),
  },
  ({ action, name, route, seconds, value }) => {
    const iso = DateTime.formatIso(DateTime.makeUnsafe(seconds * 1000));
    const timestamp = `${iso.slice(0, 10)} ${iso.slice(11, 19)} +0000 UTC`;

    const mail = hookMail(
      route,
      alertOf({ action, event: { name, timestamp, value } }, 0)
    );

    expect(mail.summary.length).toBeLessThanOrEqual(SUMMARY_LIMIT);
    expect(mail.summary).not.toMatch(/\n/u);
    expect(mail.summary).toContain(name);
    expect(mail.summary).toContain(action === "Open" ? "firing" : "resolved");
    expect(mail.summary).toContain(`value ${value}`);
    expect(mail.summary).toContain(formatPacific(seconds * 1000));
  }
);

it.effect(
  "the sample body from Axiom's custom webhook docs (default template) is recognized",
  () =>
    Effect.sync(() => {
      const mail = hookMail(
        { id: "egghead-web", secret: "invented", to: "egghead/egghead-desk" },
        alertOf({
          action: "Open",
          event: {
            body: "Current value of 57347 is above or equal to the threshold value of 0",
            description: "",
            groupKeys: null,
            groupValues: null,
            matchedEvent: null,
            monitorID: "CabI3w142069etTgd0",
            queryEndTime: "2024-06-28 14:55:57.631364493 +0000 UTC",
            queryStartTime: "2024-06-28 14:45:57.631364493 +0000 UTC",
            timestamp: "2024-06-28 14:55:57 +0000 UTC",
            title: "Axiom Monitor Test Triggered",
            value: 57_347,
          },
        })
      );

      expect(mail.summary).toBe(
        "egghead-web warn: Axiom Monitor Test Triggered firing, value 57347, Jun 28, 7:55 AM PT"
      );
      expect(mail.wake).toBe(false);
    })
);

it.prop(
  "an action nested under event, as some templates send it, decodes like the top-level form",
  {
    action: Arbitrary.schema(Action),
    monitor: Arbitrary.schema(Word),
    route: Arbitrary.schema(HookRoute),
  },
  ({ action, monitor, route }) => {
    const mapped = routeOf(route, { monitors: { [monitor]: "critical" } });

    const fields = {
      monitorID: monitor,
      title: "Axiom Monitor Test Triggered",
      value: 57_347,
    };

    const nested = hookMail(mapped, alertOf({ event: { ...fields, action } }));

    const flat = hookMail(mapped, alertOf({ action, event: fields }));

    expect(nested.wake).toBe(action === "Open");
    expect(nested.summary).toBe(flat.summary);
  }
);

const HIGH_ENTROPY = "Zq8xT4mW2pL9vK6nR3sY7bH5cJ1dF0gE";

const Planted = Schema.Struct({
  github: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9]{36}$/u)),
  place: Schema.Literals(["title", "body", "unknown", "header"]),
  shift: Schema.Int.check(Schema.isBetween({ maximum: 31, minimum: 0 })),
});

it.prop(
  "credential-shaped values never reach the sealed summary or body",
  { planted: Arbitrary.schema(Planted), route: Arbitrary.schema(HookRoute) },
  ({ planted, route }) => {
    const github = `ghp_${planted.github}`;
    const rotated = `${HIGH_ENTROPY.slice(planted.shift)}${HIGH_ENTROPY.slice(0, planted.shift)}`;
    const labelled = `api_key=${rotated}`;
    const bearer = `Bearer opaque${planted.shift}value`;
    const text = `leaked ${github} and ${labelled}`;

    const payload = Match.value(planted.place).pipe(
      Match.when("title", () => ({ action: "Open", event: { title: text } })),
      Match.when("body", () => ({
        action: "Open",
        event: { body: text, matchedEvent: { note: text } },
      })),
      Match.when("unknown", () => ({ dump: text })),
      Match.orElse(() => ({
        action: "Open",
        headers: { Authorization: bearer },
      }))
    );

    const mail = hookMail(route, alertOf(payload));

    for (const secret of [github, rotated, bearer]) {
      expect(mail.summary).not.toContain(secret);
      expect(mail.body).not.toContain(secret);
    }

    expect(
      Option.isNone(findSecret({ body: mail.body, summary: mail.summary }))
    ).toBe(true);
  }
);

it.prop(
  "stage hooks refuse two routes naming the same webhook secret",
  { route: Arbitrary.schema(HookRoute), twin: Arbitrary.schema(HookRoute) },
  ({ route, twin }) => {
    const settings = (secret: string) => ({
      journal: "/example/journal",
      notify: "example/desk",
      origin: "https://hooks.example.invalid",
      routes: [route, { ...twin, id: `${route.id.slice(0, 30)}-b`, secret }],
    });

    expect(Schema.is(HookSettings)(settings(route.secret))).toBe(false);
    expect(Schema.is(HookSettings)(settings(`${route.secret}-other`))).toBe(
      true
    );
  }
);

it.prop(
  "the final scan withholds any mail text that still carries a credential, and leaves clean mail alone",
  {
    planted: Arbitrary.schema(Planted),
    route: Arbitrary.schema(HookRoute),
    where: Arbitrary.schema(Schema.Literals(["summary", "body", "none"])),
  },
  ({ planted, route, where }) => {
    const token = `ghp_${planted.github}`;
    const alert = alertOf({ action: "Open" });

    const mail = {
      body: where === "body" ? `detail ${token}` : "detail",
      cc: [],
      summary: where === "summary" ? `alert ${token}` : "alert",
      to: route.to,
      wake: true,
    };

    const guarded = withholdLeaks(route, alert, mail);

    if (where === "none") {
      expect(guarded).toEqual(mail);
    } else {
      expect(`${guarded.summary} ${guarded.body}`).not.toContain(token);
      expect(guarded.summary).toContain("withheld");
      expect(guarded.wake).toBe(true);
    }
  }
);

it.prop(
  "a valid nested action wins even when top-level fields are invalid",
  {
    action: Arbitrary.schema(Action),
    junk: Arbitrary.schema(Schema.Json),
    monitor: Arbitrary.schema(Word),
    route: Arbitrary.schema(HookRoute),
  },
  ({ action, junk, monitor, route }) => {
    const mapped = routeOf(route, { monitors: { [monitor]: "critical" } });
    const fields = { action, monitorID: monitor, value: 7 };
    const clean = hookMail(mapped, alertOf({ event: fields }));

    const noisy = hookMail(
      mapped,
      alertOf({
        action: junk === "Open" || junk === "Closed" ? 42 : junk,
        event: fields,
        labels: "not-an-array",
        value: { nested: junk },
      })
    );

    expect(noisy.wake).toBe(action === "Open");
    expect(noisy.wake).toBe(clean.wake);

    const contradicted = hookMail(
      mapped,
      alertOf({
        action: action === "Open" ? "Closed" : "Open",
        event: fields,
      })
    );

    expect(contradicted.wake).toBe(clean.wake);
  }
);

const SensitiveKey = Schema.Literals([
  "token",
  "Authorization",
  "apiKey",
  "clientSecret",
  "password",
]);

it.prop(
  "everything under a credential-named key is redacted, arrays and objects included",
  {
    container: Arbitrary.schema(Schema.Literals(["array", "object", "nested"])),
    key: Arbitrary.schema(SensitiveKey),
    seed: Arbitrary.schema(Schema.Int),
  },
  ({ container, key, seed }) => {
    const opaque = `opaque${Math.abs(seed)}`;

    const value = Match.value(container).pipe(
      Match.when("array", () => [opaque, "second"]),
      Match.when("object", () => ({ inner: opaque })),
      Match.orElse(() => [{ deeper: [opaque] }])
    );

    const mail = hookMail(
      { id: "example-web", secret: "invented", to: "example/desk" },
      alertOf({
        action: "Open",
        event: { title: "t" },
        headers: { [key]: value },
      })
    );

    expect(mail.body).not.toContain(opaque);
    expect(mail.body).toContain("[redacted]");
  }
);
