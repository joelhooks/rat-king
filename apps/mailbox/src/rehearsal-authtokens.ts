import * as Hosted from "./hosted-worker.ts";
import { diverge } from "./replica-restore.ts";

export class AuthTokens extends Hosted.AuthTokens {
  constructor(...args: ConstructorParameters<typeof Hosted.AuthTokens>) {
    super(...args);
    diverge(args[0]);
  }
}
