import * as Hosted from "./hosted-worker.ts";
import { restore } from "./replica-restore.ts";

export class Issuer extends Hosted.Issuer {
  restore(body: string, digest: string) {
    return restore(this.ctx, "ISSUER", body, digest);
  }
}
