/**
 * Base64 for bytes in JSON, as proto3 JSON writes them: standard alphabet
 * with padding out, and standard or URL-safe, padded or not, in.
 */

const BASE64 = /^[A-Za-z0-9+/_-]*={0,2}$/;

/** Whether `value` is base64 that {@link base64ToBytes} reads. */
export const isBase64 = (value: string): boolean =>
  BASE64.test(value) && (value.endsWith("=") ? value.length % 4 === 0 : value.length % 4 !== 1);

/** The bytes of base64 `value`, standard or URL-safe, padded or not. */
export const base64ToBytes = (value: string): Uint8Array => {
  const bin = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};

/** `bytes` as padded standard base64. */
export const bytesToBase64 = (bytes: Uint8Array): string => {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
};
