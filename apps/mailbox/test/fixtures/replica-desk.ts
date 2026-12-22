import { Desk as BaseDesk } from "../../src/replica-worker.ts";
import { exercise, verifyAlarm } from "./replica-classes.ts";

export class Desk extends BaseDesk {
  constructor(...args: ConstructorParameters<typeof BaseDesk>) {
    super(...args);
    verifyAlarm(this.ctx, this.alarm);
  }

  exercise(marker: string) {
    return exercise(this.ctx, "DESK", marker);
  }
}
