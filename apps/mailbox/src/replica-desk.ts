import * as Hosted from "./hosted-worker.ts";
import { restore } from "./replica-restore.ts";

export class Desk extends Hosted.Desk {
  restore(body: string, digest: string) {
    return restore(this.ctx, "DESK", body, digest);
  }
}
