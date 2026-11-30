/* oxlint-disable eslint/max-classes-per-file -- Effect service ports share their owning gate module. */
import { Clock, Context, Effect, Layer, Option, Ref, Schema } from "effect";

export const Peer = Schema.Struct({
  authorized: Schema.Boolean,
  node: Schema.String,
  tags: Schema.Array(Schema.String),
});

export type PeerValue = typeof Peer.Type;

export class Whois extends Context.Service<
  Whois,
  {
    readonly lookup: (
      address: string
    ) => Effect.Effect<Option.Option<PeerValue>>;
  }
>()("grokbox/Whois") {}

export interface GatePolicy {
  readonly node: string;
  readonly tag: string;
}

export const admit = (
  policy: GatePolicy,
  peer: Option.Option<PeerValue>
): Option.Option<string> => {
  if (Option.isNone(peer)) {
    return Option.some("caller is not a known tailnet node");
  }

  const { authorized, node, tags } = peer.value;

  if (node !== policy.node) {
    return Option.some(`node ${node} is not ${policy.node}`);
  }

  if (!tags.includes(policy.tag)) {
    return Option.some(`node ${node} does not carry ${policy.tag}`);
  }

  if (!authorized) {
    return Option.some(`node ${node} is not authorized on the tailnet`);
  }

  return Option.none();
};

export interface Window {
  readonly limit: number;
  readonly periodMs: number;
}

export class Limit extends Context.Service<
  Limit,
  { readonly take: (key: string) => Effect.Effect<boolean> }
>()("grokbox/Limit") {}

export const limitLayer = (windows: Readonly<Record<string, Window>>) =>
  Layer.effect(
    Limit,
    Effect.gen(function* slidingWindows() {
      const seen = yield* Ref.make<Readonly<Record<string, readonly number[]>>>(
        {}
      );

      const take = Effect.fn("Grokbox.limit")(function* take(key: string) {
        const window = windows[key];

        if (window === undefined) {
          return false;
        }

        const now = yield* Clock.currentTimeMillis;

        return yield* Ref.modify(seen, (state) => {
          const recent = (state[key] ?? []).filter(
            (at) => at > now - window.periodMs
          );

          if (recent.length >= window.limit) {
            return [false, { ...state, [key]: recent }];
          }

          return [true, { ...state, [key]: [...recent, now] }];
        });
      });

      return Limit.of({ take });
    })
  );
