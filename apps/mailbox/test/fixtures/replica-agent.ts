import { Agent as BaseAgent } from "../../src/replica-worker.ts";
import { verifyAlarm, exercise } from "./replica-classes.ts";

export class Agent extends BaseAgent {
  constructor(...args: ConstructorParameters<typeof BaseAgent>) {
    super(...args);
    verifyAlarm(this.ctx, this.alarm);
  }

  exercise(marker: string) {
    const first = this.openStorage();

    return first === this.openStorage() && exercise(this.ctx, "AGENT", marker);
  }
}
