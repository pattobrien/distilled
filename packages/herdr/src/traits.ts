import { getAnn, getProps } from "@distilled.cloud/core/annotations";
import * as Schema from "@distilled.cloud/core/schema-lite-typed";
import { makeAnnotation } from "@distilled.cloud/core/trait";
import type * as AST from "effect/SchemaAST";
import * as Stream from "effect/Stream";

export { SensitiveValue } from "@distilled.cloud/core/protocol-rest";
export { applyErrorMatchers } from "@distilled.cloud/core/trait";

const eventStreamSymbol = /*@__PURE__*/ Symbol.for("@distilled.cloud/herdr/event-stream");

class EventOf {
  readonly ast: AST.AST;
  constructor(ast: AST.AST) {
    this.ast = ast;
  }
}

export const EventStream = (event: Schema.Top) =>
  Schema.declare(Stream.isStream).pipe(makeAnnotation(eventStreamSymbol, new EventOf(event.ast)));

export interface EventStreamMember {
  readonly name: PropertyKey;
  readonly event: AST.AST;
}

export const eventStreamMember = (outputAst: AST.AST): EventStreamMember | undefined => {
  for (const { name, type } of getProps(outputAst)) {
    const annotation = getAnn(type, eventStreamSymbol);
    if (annotation instanceof EventOf) return { name, event: annotation.ast };
  }
  return undefined;
};
