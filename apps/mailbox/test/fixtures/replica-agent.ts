import { Agent as BaseAgent } from "../../src/replica-worker.ts";
import { exercise } from "./replica-classes.ts";

export class Agent extends BaseAgent {
  exercise(marker: string) {
    const first = this.openStorage();

    return first === this.openStorage() && exercise(this.ctx, "AGENT", marker);
  }
}
