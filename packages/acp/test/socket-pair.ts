import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";

export const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
  Effect.runPromise(effect.pipe(Effect.scoped, Effect.timeout("4 seconds")));

/** The two ends of one connection, in memory. */
export const socketPair = Effect.gen(function* () {
  const toAgent = new TransformStream<Uint8Array, Uint8Array>();
  const toClient = new TransformStream<Uint8Array, Uint8Array>();
  const end = (readable: ReadableStream<Uint8Array>, writable: WritableStream<Uint8Array>) =>
    Socket.fromTransformStream(Effect.succeed({ readable, writable }));
  return {
    client: yield* end(toClient.readable, toAgent.writable),
    agent: yield* end(toAgent.readable, toClient.writable),
  };
});
