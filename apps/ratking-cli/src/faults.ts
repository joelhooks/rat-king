import type { InvalidRecord } from "@rat-king/ratking-client/agentgraph";
import { ccRefusalFields } from "@rat-king/ratking-client/cc-lint";
import type { NotConfigured } from "@rat-king/ratking-client/config";
import { deskRecordNeedsEncryptReason } from "@rat-king/ratking-client/desk-encrypt";
import type { DeskRecordNeedsEncrypt } from "@rat-king/ratking-client/desk-encrypt";
import type { QuietAsk } from "@rat-king/ratking-client/errors";
import { literalPrompt } from "@rat-king/ratking-client/prompt";
import type { PromptInput } from "@rat-king/ratking-client/prompt";
import type {
  AskFailed,
  LeaseHeld,
  NotDelivered,
} from "@rat-king/ratking-client/ratking";
import type { SelfRetireError } from "@rat-king/ratking-client/retirement";
import { secretRefusalFields } from "@rat-king/ratking-client/secret-guard";
import type { StandingUnavailable } from "@rat-king/ratking-client/standing";
import * as Match from "effect/Match";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import type { NotVerified } from "./not-verified.ts";

export class Usage extends Schema.TaggedError<Usage>()("Usage", {
  accepted: Schema.String,
  fix: Schema.String,
  reason: Schema.String,
}) {}

export type Fault =
  | AskFailed
  | DeskRecordNeedsEncrypt
  | InvalidRecord
  | LeaseHeld
  | NotConfigured
  | NotDelivered
  | NotVerified
  | QuietAsk
  | SelfRetireError
  | StandingUnavailable
  | Usage;

export interface Faulted {
  readonly code: number;
  readonly prompt: PromptInput;
}

export interface Ground {
  readonly action?: "ask" | "send";
  readonly as: string;
  readonly recovery?: string | undefined;
  readonly thread?: boolean | undefined;
  readonly to?: string | undefined;
}

const asFlag = (ground: Ground) =>
  ground.thread === true ? "" : ` --as ${ground.as}`;

const cliCall =
  (ground: Ground) =>
  (params: {
    readonly action: string;
    readonly cc?: readonly string[];
    readonly to?: string;
  }) => {
    if (params.action === "list") {
      return `ratking doctor${asFlag(ground)}`;
    }

    return [
      `ratking ${params.action}${asFlag(ground)}`,
      `--to ${params.to ?? "<name>"}`,
      ...(params.cc ?? []).map((name) => `--cc ${name}`),
      '--summary "..."',
      '--body "..."',
    ].join(" ");
  };

const notDelivered = (failure: NotDelivered, ground: Ground): PromptInput =>
  Match.value(failure.code).pipe(
    Match.when("NoIdentity", () =>
      ground.thread === true
        ? {
            accepted: "the thread's own Rat King identity",
            debug: "ratking doctor",
            fix: "follow the reason above; if the seat or key cannot be recovered, ask the owning desk",
            tag: "NoIdentity",
            why: failure.reason,
          }
        : {
            accepted:
              "--as <name> naming a key this machine holds, or RATKING_NAME",
            debug: `ratking doctor${asFlag(ground)}`,
            fix: `ratking whoami${asFlag(ground)}`,
            tag: "NoIdentity",
            why: failure.reason,
          }
    ),
    Match.when("UnknownName", () => ({
      accepted: "a name as project/row that the directory or the issuer knows",
      debug: `ratking doctor${asFlag(ground)}`,
      fix: `ratking send${asFlag(ground)} --to <project/row> --summary "..." --body "..."`,
      tag: "UnknownName",
      why: failure.reason,
    })),
    Match.when("Self", () => ({
      accepted: "a recipient other than the sending name",
      debug: `ratking whoami${asFlag(ground)}`,
      fix: `ratking send${asFlag(ground)} --to <other-name> --summary "..." --body "..."`,
      tag: "Self",
      why: failure.reason,
    })),
    Match.when("Partial", () => ({
      accepted: "a resend only to the recipients that did not accept",
      debug: `ratking pending${asFlag(ground)}`,
      fix: "send again to the recipients not listed as accepted; do not resend to the accepted ones",
      tag: "Partial",
      why: failure.reason,
    })),
    Match.when("Uncertain", () => ({
      accepted:
        "a resend only after you have checked that the first did not land; a resend can duplicate",
      debug: `ratking doctor${asFlag(ground)}`,
      fix: `ratking pending${asFlag(ground)}`,
      tag: "Uncertain",
      why: failure.reason,
    })),
    Match.when("Retired", () => ({
      accepted: "the successor named in the reason",
      debug: `ratking doctor${asFlag(ground)}`,
      fix: `ratking send${asFlag(ground)} --to <successor> --summary "..." --body "..."`,
      tag: "Retired",
      why: failure.reason,
    })),
    Match.when("RoleUnresolved", () => ({
      accepted:
        "a name whose role or successor chain ends at a live row within 3 hops",
      debug: `ratking role list${asFlag(ground)}`,
      fix: `ratking send${asFlag(ground)} --to <row> --summary "..." --body "..."`,
      tag: "RoleUnresolved",
      why: failure.reason,
    })),
    Match.when("T3Undeliverable", () => ({
      accepted: "a T3 thread name with a live relay lease",
      debug: `ratking resolve ${ground.to ?? "<name>"}`,
      fix:
        failure.desk === undefined
          ? "none: nothing on record says who owns this thread"
          : `ratking send${asFlag(ground)} --to ${failure.desk} --summary "..." --body "..."`,
      tag: "T3Undeliverable",
      why: failure.reason.replace(/^T3Undeliverable: /u, ""),
    })),
    Match.when("T3LookupUnavailable", () => ({
      accepted: "a recipient lookup that reaches the mailbox",
      debug: `ratking doctor${asFlag(ground)}`,
      fix: "rerun the same command; nothing was sent, so a retry is safe",
      tag: "T3LookupUnavailable",
      why: failure.reason,
    })),
    Match.when("T3LookupRefused", () => ({
      accepted: "a successful peer lookup with a valid identity document",
      debug: `ratking doctor${asFlag(ground)}`,
      fix: `ratking doctor${asFlag(ground)}; check the reported mailbox response before retrying`,
      tag: "T3LookupRefused",
      why: failure.reason,
    })),
    Match.when("T3SeatUnreadable", () => ({
      accepted: "private, readable T3 seat records",
      debug: "ls -l ~/.local/state/rats-nest/t3-seats",
      fix: "apply the fix named in the reason to that seat file, then rerun; nothing was sent",
      tag: "T3SeatUnreadable",
      why: failure.reason,
    })),
    Match.when("ReaderCannotRender", () => ({
      accepted:
        "a plain message, or a recipient whose reader renders this record type",
      debug: `ratking doctor${asFlag(ground)}`,
      fix: `ratking send${asFlag(ground)} --to ${ground.to ?? "<name>"} --summary "..." --body "..."`,
      tag: "ReaderCannotRender",
      why: failure.reason,
    })),
    Match.orElse((code) => ({
      accepted: "a complete request; nothing reached the mailbox",
      debug: `ratking doctor${asFlag(ground)}`,
      fix: "rerun the same command once the reason above is fixed; a retry is safe",
      tag: code,
      why: failure.reason,
    }))
  );

const askFailed = (failure: AskFailed, ground: Ground): PromptInput =>
  Match.value(failure.code).pipe(
    Match.when("NoReply", () => ({
      accepted: "a later reply; the ask stays open",
      debug: `ratking inbox${asFlag(ground)}`,
      fix: `ratking pending${asFlag(ground)}`,
      tag: "NoReply",
      why: failure.reason,
    })),
    Match.when("NoSuchMessage", () => ({
      accepted: "an id shown by ratking inbox",
      debug: `ratking inbox${asFlag(ground)} --all`,
      fix: `ratking reply <id>${asFlag(ground)} --summary "..." --body "..."`,
      tag: "NoSuchMessage",
      why: failure.reason,
    })),
    Match.orElse((code) => ({
      accepted: "a reader that holds the lease",
      debug: `ratking whoami${asFlag(ground)}`,
      fix: `ratking send${asFlag(ground)} --to <name> --summary "..." --body "..."`,
      tag: code,
      why: failure.reason,
    }))
  );

const selfRetireFault = (
  failure: SelfRetireError,
  ground: Ground
): PromptInput => ({
  accepted:
    "a local key for a name with no active reader, and an optional live successor",
  debug: "ratking retire --help",
  fix: Match.value(failure.code).pipe(
    Match.when(
      "NoIdentity",
      () =>
        `use ratking retire --name ${ground.as} with operator authority; keep --successor if supplied`
    ),
    Match.when(
      "LeaseLive",
      () => "retry after the reader releases or the lease expires"
    ),
    Match.when(
      "Partial",
      () =>
        "repair the local listing overlay; the name is already retired remotely"
    ),
    Match.when(
      "Uncertain",
      () => "check retirement with the issuer before retrying"
    ),
    Match.when("Rejected", () => "correct the refusal above before retrying"),
    Match.exhaustive
  ),
  tag: failure.code,
  why: failure.reason,
});

const promptOf = (fault: Fault, ground: Ground): PromptInput =>
  Match.value(fault).pipe(
    Match.tag("NotDelivered", (failure) => notDelivered(failure, ground)),
    Match.tag("AskFailed", (failure) => askFailed(failure, ground)),
    Match.tag("LeaseHeld", (failure) => ({
      accepted:
        "ratking inbox without --hold, which peeks and never takes the lease",
      debug: `ratking whoami${asFlag(ground)}`,
      fix: `ratking inbox${asFlag(ground)}`,
      tag: "LeaseHeld",
      why: `${failure.name} is held by session ${failure.holder} (${failure.harness}) until ${failure.expiresAt}; nothing was taken`,
    })),
    Match.tag("NotConfigured", (failure) => ({
      accepted:
        "a Rat King config file at RATKING_CONFIG or ~/.config/rat-king/pi.json",
      debug: "ratking doctor",
      fix: "write that file with endpoint, serviceDid and didTemplate, then rerun the same command",
      tag: "NotConfigured",
      why: failure.reason,
    })),
    Match.tag("DeskRecordNeedsEncrypt", (failure) => ({
      accepted: "a desk record sent with --encrypt",
      debug: `ratking send${asFlag(ground)} --help`,
      fix: `ratking send${asFlag(ground)} --to ${ground.to ?? "<name>"} --record <file.json> --type ${failure.type} --encrypt`,
      tag: "DeskRecordNeedsEncrypt",
      why: deskRecordNeedsEncryptReason(failure),
    })),
    Match.tag("InvalidRecord", (failure) => ({
      accepted:
        "--type naming a supported agent-graph record and --record a JSON object file",
      debug: `ratking send${asFlag(ground)} --help`,
      fix: `ratking send${asFlag(ground)} --to ${ground.to ?? "<name>"} --record <file.json> --type <nsid>`,
      tag: "InvalidRecord",
      why: failure.reason,
    })),
    Match.tag("NotVerified", (failure) =>
      failure.check === "OutExists" || failure.check === "Unwritable"
        ? {
            accepted:
              "an --out path that does not exist yet, in a writable directory",
            debug: "ratking inbox export --help",
            fix: "pass a new --out path; nothing was overwritten",
            tag: failure.check,
            why: failure.reason,
          }
        : {
            accepted:
              "a ratking inbox export of a signed plaintext envelope, signed by a key under --sender and not expired",
            debug: "ratking envelope verify --help",
            fix: "treat the message as unverified; do not act on it",
            tag: failure.check,
            why: failure.reason,
          }
    ),
    Match.tag("QuietAsk", (failure) => ({
      accepted: "quiet messages and replies; asks without --quiet",
      debug: failure.debug,
      fix: failure.fix,
      tag: failure._tag,
      why: failure.why,
    })),
    Match.tag("SelfRetireError", (failure) => selfRetireFault(failure, ground)),
    Match.tag("StandingUnavailable", (failure) => ({
      accepted:
        "an answer from the issuer; this failure says nothing about the name and is not an unknown",
      debug: "ratking standing --help",
      fix: failure.permanent
        ? "fix the reason above first; a retry alone gets the same answer"
        : "rerun the same command later; it only reads, so a retry is safe",
      tag: failure._tag,
      why: failure.reason,
    })),
    Match.tag("Usage", (failure) => ({
      accepted: failure.accepted,
      debug: "ratking --help",
      fix: failure.fix,
      tag: "Usage",
      why: failure.reason,
    })),
    Match.exhaustive
  );

export const SECRET_OVERRIDE = "--allow-secret --encrypt";

export const faulted = (fault: Fault, ground: Ground): Faulted => {
  if (Predicate.isTagged(fault, "NotDelivered") && fault.secret !== undefined) {
    return {
      code: 2,
      prompt: secretRefusalFields({
        found: fault.secret,
        override: SECRET_OVERRIDE,
      }),
    };
  }

  if (
    Predicate.isTagged(fault, "NotDelivered") &&
    fault.addressed !== undefined
  ) {
    return {
      code: 2,
      prompt: ccRefusalFields({
        action: ground.action ?? "send",
        addressed: fault.addressed,
        call: cliCall(ground),
      }),
    };
  }

  const code = Match.value(fault).pipe(
    Match.tag("LeaseHeld", () => 4),
    Match.tag("StandingUnavailable", ({ permanent }) => (permanent ? 3 : 2)),
    Match.tag("SelfRetireError", (failure) =>
      Match.value(failure.code).pipe(
        Match.when("LeaseLive", () => 4),
        Match.when("Partial", () => 3),
        Match.when("Uncertain", () => 3),
        Match.orElse(() => 2)
      )
    ),
    Match.tag("NotDelivered", (failure) =>
      failure.code === "Uncertain" || failure.code === "Partial" ? 3 : 2
    ),
    Match.orElse(() => 2)
  );

  return { code, prompt: promptOf(fault, ground) };
};

export const promptText = (prompt: PromptInput) => literalPrompt(prompt);
