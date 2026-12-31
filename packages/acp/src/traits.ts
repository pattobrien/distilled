/**
 * ACP SDK trait surface -- hand-written. The generated messages import
 * `SensitiveValue` for members that hold a secret, and `OpenTag` for the tag
 * of a kind the schema does not name.
 */

export { SensitiveValue } from "@distilled.cloud/core/protocol-rest";

declare const unrecognized: unique symbol;

/**
 * The tag of a union's open arm: an extension's, which starts with `_`, or
 * one a later ACP adds. No kind the schema names has this type, so a check of
 * the tag narrows the union.
 */
export type OpenTag = `_${string}` | `${string & { readonly [unrecognized]: never }}`;
