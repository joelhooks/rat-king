import { promisify } from "node:util";

export const asyncStep = <M, R>(step: (model: M, real: R) => void) =>
  promisify((model: M, real: R, done: (error: Error | null) => void): void => {
    step(model, real);
    done(null);
  });
