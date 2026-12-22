// @effect-diagnostics globalFetch:off -- Composition root supplies the sole outbound transport, guarded inside the model adapter.
import { makeHostedAgent } from "@rat-king/agent-runtime/hosted";
import type { HostedBindings } from "@rat-king/agent-runtime/hosted";

import {
  agentMailbox,
  noticeSender,
  resolveAgentKey,
  resolveNoticeDesk,
} from "./agent-mailbox.ts";
import type { Bindings } from "./bindings.ts";

export const Agent = makeHostedAgent<Bindings & HostedBindings>({
  desk: resolveNoticeDesk,
  mailbox: () => {
    const cache = {};

    return (env, did, signing) => agentMailbox(env, did, signing, cache);
  },
  noticeSender,
  outbound: globalThis.fetch.bind(globalThis),
  resolve: resolveAgentKey,
});

export { Mailbox, AuthTokens, Issuer, Desk } from "./worker.ts";

export { default } from "./worker.ts";
