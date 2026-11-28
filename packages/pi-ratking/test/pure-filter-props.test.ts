import { it } from "@effect/vitest";
import * as Prefs from "@rat-king/lexicon/attention.prefs";
import { ruleVerdict } from "@rat-king/ratking-client/attend";
import { injects, recipientLevels } from "@rat-king/ratking-client/delivery";
import { DateTime, Schema } from "effect";
import { expect } from "vitest";

const label = Schema.String.check(Schema.isPattern(/^[a-z]{1,12}$/u));

const minute = Schema.Int.check(
  Schema.isBetween({ maximum: 1440, minimum: 1 })
);

const routes = Schema.Literals(["wake", "quiet", "digest", "hide"]);

const decodeRule = Schema.decodeUnknownSync(Prefs.Rule);

const rule = (match: Prefs.MatchValue, route: typeof routes.Type = "hide") => {
  const base = { id: "test", match, route };

  return decodeRule(route === "digest" ? { ...base, minutes: 1 } : base);
};

const kind = Schema.Literals(["ask", "reply", "message", "data"]);

it.prop(
  "a wildcard prefix matches the verified name but not a lookalike namespace",
  [label],
  ([project]) => {
    const rules = [rule({ from: `${project}/*` })];
    expect(
      ruleVerdict(
        { from: `${project}/writer`, kind: "message", verified: true },
        rules,
        0
      )?._tag
    ).toBe("Never");
    expect(
      ruleVerdict(
        { from: `${project}-other/writer`, kind: "message", verified: true },
        rules,
        0
      )
    ).toBeUndefined();
  }
);

it.prop(
  "an unverified display name cannot satisfy a sender filter",
  [label],
  ([name]) => {
    const from = `person-${name}`;
    expect(
      ruleVerdict({ from, kind: "message" }, [rule({ from })], 0)
    ).toBeUndefined();
  }
);

it.prop(
  "project, sender and record type constraints must all hold together",
  [label, label],
  ([project, type]) => {
    const sender = `${project}/worker`;
    const rules = [rule({ from: sender, project, type })];
    expect(ruleVerdict({ kind: "data", sender, type }, rules, 0)?._tag).toBe(
      "Never"
    );
    expect(
      ruleVerdict({ kind: "data", sender, type: `other-${type}` }, rules, 0)
    ).toBeUndefined();
  }
);

it.prop(
  "an exact sender match never treats a suffix as a wildcard",
  [label],
  ([name]) => {
    const sender = `test-${name}`;
    expect(
      ruleVerdict(
        { kind: "reply", sender: `${sender}-other` },
        [rule({ from: sender })],
        0
      )
    ).toBeUndefined();
  }
);

it.prop(
  "an expired first match does not shadow the next matching rule",
  [minute],
  ([n]) => {
    const now = n * 1000;

    const expired = decodeRule({
      id: "expired",
      match: {},
      route: "hide",
      until: DateTime.formatIso(DateTime.makeUnsafe(now)),
    });

    expect(
      ruleVerdict({ kind: "message" }, [expired, rule({}, "wake")], now)?._tag
    ).toBe("Now");
  }
);

it.prop(
  "when multiple rules match, the first supplies the route and audit id",
  [minute],
  ([minutes]) => {
    const digest = decodeRule({
      id: `first-${minutes}`,
      match: {},
      minutes,
      route: "digest",
    });

    const verdict = ruleVerdict({ kind: "message" }, [digest, rule({})], 0);
    expect(verdict?._tag).toBe("Later");
    expect(verdict).toMatchObject({
      reason: { rule: digest.id },
      window: minutes * 60_000,
    });
  }
);

it.prop(
  "a direct ask bypasses all receiver filters but a copy can be hidden",
  [label],
  ([name]) => {
    const sender = `test-${name}`;
    const rules = [rule({ from: sender })];
    expect(ruleVerdict({ kind: "ask", sender }, rules, 0)).toBeUndefined();
    expect(
      ruleVerdict({ copy: true, kind: "ask", sender }, rules, 0)?._tag
    ).toBe("Never");
  }
);

it.prop(
  "verified operator mail bypasses receiver route preferences",
  [routes],
  ([route]) => {
    expect(
      ruleVerdict(
        { kind: "reply", sender: "operator" },
        [rule({ from: "operator" }, route)],
        0
      )
    ).toBeUndefined();
  }
);

it.prop(
  "ask copies wake even if a caller sets quiet",
  [label, label, Schema.Boolean],
  ([to, cc, quiet]) => {
    expect(recipientLevels(to, [cc], "ask", quiet)).toEqual([
      { level: "wake", name: to },
      { level: "wake", name: cc },
    ]);
  }
);

it.prop(
  "settled arrivals are never injected regardless of payload kind",
  [kind, Schema.String],
  ([arrivalKind, body]) => {
    expect(injects({ body, kind: arrivalKind }, true)).toBe(false);
  }
);
