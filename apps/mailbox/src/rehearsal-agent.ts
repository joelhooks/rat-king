import * as Hosted from "./hosted-worker.ts";
import { diverge } from "./replica-restore.ts";

export class Agent extends Hosted.Agent {
  constructor(...args: ConstructorParameters<typeof Hosted.Agent>) {
    super(...args);
    diverge(args[0]);
  }
}
