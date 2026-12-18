import { mapKeys } from "@distilled.cloud/core/protocol-http";
import { type Mode, ResponseValidation } from "@distilled.cloud/core/response-validation";
import { decoderFor, withholdActual } from "@distilled.cloud/core/response-validation-strict";
import { holdsSensitive, REDACTED } from "@distilled.cloud/core/sensitive";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import {
  type EventStreamError,
  rawEvents,
  type RawEvent,
  type RexConnection,
} from "./connection.ts";
import { RexEventDecodeError } from "./errors.ts";
import { RexEvent } from "./services/events.ts";

export interface DecodedEvent {
  readonly seq: number;
  readonly event: RexEvent;
}

export type EventFrame = Result.Result<DecodedEvent, RexEventDecodeError>;

const isRexEvent = (value: unknown, exact: boolean): value is RexEvent =>
  decoderFor(RexEvent.ast, exact)(value) === undefined;

const decodeWith = (mode: Mode, raw: RawEvent): EventFrame => {
  const ast = RexEvent.ast;
  const exact = mode === "strict";
  const value = mapKeys(ast, raw.payload, "decode");
  if (isRexEvent(value, exact)) return Result.succeed({ seq: raw.seq, event: value });
  const mismatch = decoderFor(ast, exact)(value);
  const sensitive = holdsSensitive(ast);
  const detail = mismatch && (sensitive ? withholdActual(mismatch) : mismatch).message;
  return Result.fail(
    new RexEventDecodeError({
      seq: raw.seq,
      message: `event ${raw.seq} does not match RexEvent${detail ? `: ${detail}` : ""}`,
      received: sensitive ? REDACTED : raw.payload,
    }),
  );
};

export const decodeEvent = (raw: RawEvent): Effect.Effect<EventFrame> =>
  Effect.map(ResponseValidation, (mode) => decodeWith(mode, raw));

export const decodeEvents = <E, R>(
  raw: Stream.Stream<RawEvent, E, R>,
): Stream.Stream<EventFrame, E, R> => Stream.mapEffect(raw, decodeEvent);

export const events: Effect.Effect<
  Stream.Stream<EventFrame, EventStreamError>,
  never,
  RexConnection | Scope.Scope
> = /*@__PURE__*/ Effect.map(rawEvents, decodeEvents);
