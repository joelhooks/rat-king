import { Context, Effect, Layer } from "effect";

export class AfterPublish extends Context.Service<
  AfterPublish,
  { readonly run: Effect.Effect<void> }
>()("@rat-king/AfterPublish") {
  static readonly nothing = Layer.succeed(AfterPublish, { run: Effect.void });
}
