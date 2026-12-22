import { expect, test } from "vitest";
import { BOOLEAN_CONST_TRAIT, convertOpenApiToSmithy } from "../../src/codegen/openapi.ts";

test("a boolean member with one allowed value carries it", () => {
  const model = convertOpenApiToSmithy(
    {
      openapi: "3.1.0",
      info: { title: "t", version: "1" },
      paths: {
        "/switch": {
          post: {
            operationId: "createSwitch",
            requestBody: {
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/Switch" } },
              },
            },
            responses: { 200: { description: "OK" } },
          },
        },
      },
      components: {
        schemas: {
          Switch: {
            type: "object",
            properties: { off: { type: "boolean", const: true }, any: { type: "boolean" } },
          },
        },
      },
    },
    { namespace: "com.example.api", serviceName: "Example" },
  );
  const members = Object.values<any>(model.shapes).find((shape) => shape.members?.off)?.members;
  expect(members.off.target).toBe("smithy.api#Boolean");
  expect(members.off.traits[BOOLEAN_CONST_TRAIT]).toEqual({ value: true });
  expect(members.any.traits ?? {}).not.toHaveProperty([BOOLEAN_CONST_TRAIT]);
});
