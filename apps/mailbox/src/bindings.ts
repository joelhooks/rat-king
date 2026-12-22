import type { HostedBindings } from "@rat-king/agent-runtime/hosted";

import type { Desk } from "./desk-object.ts";
import type { Issuer } from "./issuer-object.ts";
import {
  bindings,
  deskMigration,
  issuerMigration,
} from "./mailbox-declaration.ts";
import type { Mailbox, AuthTokens } from "./worker.ts";

export interface Bindings {
  readonly MAILBOX: DurableObjectNamespace<Mailbox>;
  readonly AUTH_TOKENS: DurableObjectNamespace<AuthTokens>;
  readonly ISSUER?: DurableObjectNamespace<Issuer>;
  readonly DESK?: DurableObjectNamespace<Desk>;
  readonly ISSUER_DID_TEMPLATE?: string;
  readonly ISSUER_RESERVED?: string;
  readonly NAME_STATE_VIEWS?: string;
  readonly DELEGATION?: string;
  readonly SERVICE_DID: string;
  readonly DID_DOCUMENTS?: string;
  readonly LEASE_RESOLVERS?: string;
  readonly OPERATOR_DIDS?: string;
  readonly HEALTH_READER_DIDS?: string;
  readonly OBSERVER_DIDS?: string;
  readonly HOSTED_AGENTS?: string;
  readonly AGENT?: {
    readonly getByName: (did: string) => { readonly wake: () => Promise<void> };
    readonly get?: (id: DurableObjectId) => {
      readonly wake: () => Promise<void>;
    };
    readonly idFromName?: (did: string) => DurableObjectId;
    readonly idFromString?: (id: string) => DurableObjectId;
  };
  readonly AGENT_IDENTITIES_CREDENTIAL?: HostedBindings["AGENT_IDENTITIES_CREDENTIAL"];
  readonly AGENT_MODEL?: HostedBindings["AGENT_MODEL"];
  readonly AGENT_WAKE_SINCE?: string;
  readonly AGENT_DAILY_REQUESTS?: string;
  readonly AGENT_NOTICE_DESK?: string;
  readonly AGENT_STATUS_READER_DID?: string;
  readonly AGENT_THREAD_ANSWERS?: string;
  readonly AGENT_THREAD_WINDOW_MS?: string;
  readonly AGENT_UNSETTLED_MS?: string;
  readonly MODEL_GATEWAY_BASE_URL?: string;
  readonly MODEL_GATEWAY_CREDENTIAL?: string;
  readonly MODEL_GATEWAY_MODEL?: string;
}

export interface Build {
  readonly version: string;
  readonly commit: string;
  readonly serviceDid: string;
  readonly documents: string;
}

export { bindings } from "./mailbox-declaration.ts";

const hostedObjects = [
  ...bindings.durable_objects.bindings,
  { class_name: "Agent", name: "AGENT" },
];

export const hostedBindings = {
  ...bindings,
  durable_objects: { bindings: hostedObjects },
  migrations: [
    { new_sqlite_classes: ["Mailbox", "AuthTokens", "Agent"], tag: "v1" },
    issuerMigration,
    deskMigration,
  ],
};

export interface HostedBuild {
  readonly documents: string;
  readonly hostedDid: string;
  readonly wakeSince?: string;
  readonly dailyRequests?: string;
  readonly noticeDesk?: string;
  readonly statusReaderDid?: string;
  readonly threadAnswers?: string;
  readonly threadWindowMs?: string;
  readonly unsettledMs?: string;
  readonly serviceDid: string;
  readonly model: "faux" | "gateway";
  readonly gatewayUrl: string;
  readonly gatewayModel: string;
  readonly sidecar: boolean;
  readonly bundleDocuments?: boolean;
}

export const hostedVars = (input: HostedBuild) => {
  const documentVars =
    input.bundleDocuments === true ? {} : { DID_DOCUMENTS: input.documents };

  const vars = {
    AGENT_MODEL: input.model,
    ...documentVars,
    HOSTED_AGENTS: JSON.stringify([input.hostedDid]),
    SERVICE_DID: input.serviceDid,
  };

  if (input.wakeSince !== undefined) {
    Object.assign(vars, {
      AGENT_DAILY_REQUESTS: input.dailyRequests ?? "",
      AGENT_NOTICE_DESK: input.noticeDesk ?? "",
      AGENT_THREAD_ANSWERS: input.threadAnswers ?? "3",
      AGENT_THREAD_WINDOW_MS: input.threadWindowMs ?? "600000",
      AGENT_UNSETTLED_MS: input.unsettledMs ?? "900000",
      AGENT_WAKE_SINCE: input.wakeSince,
    });
  }

  if (input.statusReaderDid !== undefined && input.statusReaderDid !== "") {
    Object.assign(vars, { AGENT_STATUS_READER_DID: input.statusReaderDid });
  }

  if (input.model === "gateway") {
    Object.assign(vars, {
      MODEL_GATEWAY_BASE_URL: input.gatewayUrl,
      MODEL_GATEWAY_MODEL: input.gatewayModel,
    });
  }

  if (input.sidecar) {
    Object.assign(vars, {
      CLAUDE_SIDECAR_BASE_URL: "http://127.0.0.1:18789/v1",
    });
  }

  return vars;
};

export const configuration = (main: string, build: Build) => ({
  ...bindings,
  define: {
    __BUNDLE_COMMIT__: JSON.stringify(build.commit),
    __BUNDLE_VERSION__: JSON.stringify(build.version),
  },
  main,
  vars: { DID_DOCUMENTS: build.documents, SERVICE_DID: build.serviceDid },
});
