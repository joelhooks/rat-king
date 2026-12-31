import { Effect, Predicate } from "effect";

import { refuse } from "./files.ts";
import type { Interface } from "./host-shell.ts";
import { mismatchReport } from "./listener-report.ts";
import {
  assessListeners,
  classifyListeners,
  readListeners,
  warnForeign,
} from "./listeners.ts";

export const listenerProbe = Effect.fn("Celld.listenerProbe")(
  function* listeners(
    shell: Pick<Interface, "exec">,
    publicIPv4: string,
    nodeExpected: boolean,
    sidecarExpected?: boolean
  ) {
    const evidence = yield* readListeners(shell);

    yield* warnForeign(evidence.text, evidence.unitCgroups);

    const assessment = assessListeners(
      evidence.text,
      publicIPv4,
      nodeExpected,
      sidecarExpected === true,
      evidence.unitCgroups
    );

    if (Predicate.isTagged(assessment, "Violation")) {
      const { owned, foreign } = classifyListeners(
        evidence.text,
        evidence.unitCgroups
      );

      return yield* refuse(
        `Listener contract did not match: ${mismatchReport(owned, foreign)}`
      );
    }

    if (!Predicate.isTagged(assessment, "Ready")) {
      return yield* refuse("Listener contract did not match");
    }

    return assessment.receipt;
  }
);
