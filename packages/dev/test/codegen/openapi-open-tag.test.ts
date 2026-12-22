import { expect, test } from "vitest";
import { convertOpenApiToSmithy, OPEN_TAG_TRAIT } from "../../src/codegen/openapi.ts";

const arm = (type: object) => ({ type: "object", properties: { type }, required: ["type"] });

test("a union's catch-all tag carries the tags the other arms take", () => {
  const known = ["text", "image"];
  const model = convertOpenApiToSmithy(
    {
      openapi: "3.1.0",
      info: { title: "t", version: "1" },
      paths: {
        "/blocks": {
          get: {
            operationId: "getBlock",
            responses: {
              200: {
                description: "OK",
                content: {
                  "application/json": { schema: { $ref: "#/components/schemas/Holder" } },
                },
              },
            },
          },
        },
      },
      components: {
        schemas: {
          Holder: {
            type: "object",
            properties: {
              other: { $ref: "#/components/schemas/Other" },
              text: { $ref: "#/components/schemas/Text" },
            },
          },
          Text: arm({ type: "string", enum: ["text"] }),
          Other: arm({ type: "string", not: { enum: known } }),
        },
      },
    },
    { namespace: "com.example.api", serviceName: "Example" },
  );
  const shapes = model.shapes as Record<string, any>;
  const traitsOf = (shape: string) => shapes[`com.example.api#${shape}`].members.type.traits;
  expect(traitsOf("Other")[OPEN_TAG_TRAIT]).toEqual({ known });
  expect(traitsOf("Text")).not.toHaveProperty([OPEN_TAG_TRAIT]);
});
