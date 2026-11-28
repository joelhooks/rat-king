import { it } from "@effect/vitest";
import { Option, Schema } from "effect";
import { expect } from "vitest";

import { ccAddressed, ccLint, fixParams, fyiHint } from "../src/cc-lint.ts";
import { id, integer } from "./client-rule-inputs.ts";

it.prop(
  "a shared unqualified row name refers to the primary, not a CC in another project",
  [id],
  ([n]) => {
    const name = `reader-${n}`;
    expect(
      ccAddressed({
        cc: [`other/${name}`],
        texts: [`@${name}, please check`],
        to: `primary/${name}`,
      })
    ).toEqual(Option.none());
  }
);

it.prop(
  "a URL path or email local part containing an at-sign is not a CC mention",
  [id, Schema.Literals(["https://fixture.invalid/", "alias@", "user"])],
  ([n, prefix]) => {
    const cc = `reader-${n}`;
    expect(
      ccAddressed({ cc: [cc], texts: [`${prefix}@${cc}`], to: "primary" })
    ).toEqual(Option.none());
  }
);

it.prop(
  "the repair promotes exactly the addressed CC and preserves the other copy order",
  [id, id, Schema.Literals(["ask", "send"])],
  ([n, other, action]) => {
    const name = `target-${n}`;
    const to = `owner-${n}`;
    const first = `first-${other}`;
    const last = `last-${other}`;

    const fix = fixParams(action, {
      cc: [first, name, last, name],
      name,
      snippet: `@${name}`,
      to,
    });

    expect(fix).toMatchObject({ action, cc: [to, first, last], to: name });
  }
);

it.prop(
  "a refusal excerpt stays on the matched line and stays within sixty units",
  [id, integer(80, 150)],
  ([n, length]) => {
    const cc = `reader-${n}`;

    const address = Option.getOrThrow(
      ccAddressed({
        cc: [cc],
        texts: [
          `ignore before\n${"x".repeat(length)} @${cc} check ${"y".repeat(length)}\nignore after`,
        ],
        to: "primary",
      })
    );

    expect(address.snippet).toContain(`@${cc}`);
    expect(address.snippet).not.toContain("\n");
    expect(address.snippet.length).toBeLessThanOrEqual(60);
  }
);

it.prop(
  "structured data cannot be misread as a request in the CC lint",
  [id, Schema.String],
  ([n, rest]) => {
    const name = `fixture-${n}`;
    const body = Option.some(`@${name} ${rest}`);
    expect(
      ccLint({
        body,
        ccOnPurpose: false,
        kind: "data",
        names: ["primary", name],
        summary: undefined,
      })
    ).toEqual(Option.none());
  }
);

it.prop(
  "completed deployment status can be FYI without sounding like a deploy command",
  [id, Schema.Literals(["finished", "passed", "completed", "failed"])],
  ([n, status]) => {
    expect(
      fyiHint({ body: `FYI: deploy ${status}. Build ${n}.`, to: "primary" })
    ).toContain("reads like an FYI");
  }
);

it.prop(
  "a direct action sentence after a status lead overrides the FYI hint",
  [id, Schema.Literals(["Please check", "Confirm", "Deploy"])],
  ([n, action]) => {
    expect(
      fyiHint({
        body: `FYI: deploy finished. ${action} build ${n}.`,
        to: "primary",
      })
    ).toBeUndefined();
  }
);

it.prop(
  "FYI never suggests quiet for a message that directly mentions its recipient",
  [id],
  ([n]) => {
    const to = `primary-${n}`;
    expect(
      fyiHint({ body: `FYI: build ${n} done, @${to}.`, to })
    ).toBeUndefined();
  }
);
