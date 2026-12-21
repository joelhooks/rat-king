import * as Hosted from "./hosted-worker.ts";
import { diverge } from "./replica-restore.ts";

export class Desk extends Hosted.Desk {
  constructor(...args: ConstructorParameters<typeof Hosted.Desk>) {
    super(...args);
    diverge(args[0]);
  }
}
