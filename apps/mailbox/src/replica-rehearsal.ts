import { Mailbox as ColdMailbox } from "./replica-mailbox.ts";
import { diverge } from "./replica-restore.ts";

export { default } from "./hosted-worker.ts";

export { Agent } from "./rehearsal-agent.ts";

export { AuthTokens } from "./rehearsal-authtokens.ts";

export { Desk } from "./rehearsal-desk.ts";

export { Issuer } from "./rehearsal-issuer.ts";

export class Mailbox extends ColdMailbox {
  constructor(...args: ConstructorParameters<typeof ColdMailbox>) {
    super(args[0], args[1], diverge);
  }
}
