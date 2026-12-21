import * as Hosted from "./hosted-worker.ts";
import { standbyAlarm } from "./replica-alarm.ts";
import { restore } from "./replica-restore.ts";

export class Agent extends Hosted.Agent {
  constructor(...args: ConstructorParameters<typeof Hosted.Agent>) {
    super(...args);
    void this.ctx.blockConcurrencyWhile(this.openStorage.bind(this));
  }

  override alarm = standbyAlarm(this.ctx);

  restore(body: string, digest: string) {
    return restore(this.ctx, "AGENT", body, digest);
  }
}
