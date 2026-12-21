import * as Hosted from "./hosted-worker.ts";
import { diverge } from "./replica-restore.ts";

export class Issuer extends Hosted.Issuer {
  constructor(...args: ConstructorParameters<typeof Hosted.Issuer>) {
    super(...args);
    diverge(args[0]);
  }
}
