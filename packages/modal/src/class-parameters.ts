/**
 * Modal class parameters -- hand-written.
 *
 * `FunctionBindParams` takes a parameterized class's parameters as the
 * protobuf bytes of a `ClassParameterSet` (proto, not JSON: the bytes
 * identify the bound function, so they must match what Modal's clients
 * send). This encodes them with the package's descriptors.
 */

import { encodeMessageOrThrow } from "@distilled.cloud/core/protobuf";
import { descriptors } from "./descriptors.ts";

/** One parameter value: `ClassParameterValue`, one value field set. */
export interface ClassParameterValue {
  readonly name: string;
  readonly type: string;
  readonly stringValue?: string;
  /** int64, as a decimal string. */
  readonly intValue?: string;
  readonly bytesValue?: Uint8Array;
  readonly boolValue?: boolean;
}

/**
 * The `serialized_params` for `FunctionBindParams`. Pass the values in the
 * class's schema order (`classParameterInfo.schema`).
 */
export const serializeClassParameters = (
  parameters: ReadonlyArray<ClassParameterValue>,
): Uint8Array =>
  // oxlint-disable-next-line distilled/or-throw -- a public synchronous helper, so its name and return type stay: it throws for a value that does not fit its field
  encodeMessageOrThrow(descriptors, "modal.client.ClassParameterSet", { parameters });
