import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Socket from "effect/socket/Socket";

export interface Connection {
  readonly socketPath: string;
  readonly socket: Effect.Effect<Socket.Socket>;
}

export class HerdrConnection
  extends /*@__PURE__*/ Context.Service<HerdrConnection, Connection>()(
    "@distilled.cloud/herdr/HerdrConnection",
  ) {}
