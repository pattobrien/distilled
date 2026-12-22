import * as Category from "@distilled.cloud/core/category";
import { mapKeys } from "@distilled.cloud/core/protocol-http";
import { decoderFor, withholdActual } from "@distilled.cloud/core/response-validation-strict";
import * as Schema from "@distilled.cloud/core/schema-lite-typed";
import * as Effect from "effect/Effect";
import type * as EffectSchema from "effect/Schema";
import * as Schemas from "./internal/code_schemas.ts";
import type { CodeError, CodeMessageNotice } from "./unstable-services/code_channels.ts";

export class DecodeError
  extends /*@__PURE__*/ Schema.TaggedError<DecodeError>()("DecodeError", {
    message: Schema.String,
    cause: /*@__PURE__*/ Schema.optional(Schema.Unknown),
  }).pipe(Category.withParseError) {}

const decodeAs = <A>(
  name: string,
  schema: EffectSchema.Schema<A>,
  body: unknown,
): Effect.Effect<A, DecodeError> =>
  Effect.suspend(() => {
    const value = mapKeys(schema.ast, body, "decode");
    const mismatchOf = decoderFor(schema.ast);
    const matches = (input: unknown): input is A => mismatchOf(input) === undefined;
    if (matches(value)) return Effect.succeed(value);
    const mismatch = mismatchOf(value);
    const cause = mismatch && withholdActual(mismatch);
    return Effect.fail(
      new DecodeError({ message: `not a ${name}: ${cause?.message ?? "mismatch"}`, cause }),
    );
  });

export const decodeMessageNotice = (body: string): Effect.Effect<CodeMessageNotice, DecodeError> =>
  Effect.try({
    try: (): unknown => JSON.parse(body),
    catch: () => new DecodeError({ message: "not a CodeMessageNotice: the body is not JSON" }),
  }).pipe(Effect.flatMap((json) => decodeAs("CodeMessageNotice", Schemas.CodeMessageNotice, json)));

export const decodeError = (body: unknown): Effect.Effect<CodeError, DecodeError> =>
  decodeAs("CodeError", Schemas.CodeError, body);
