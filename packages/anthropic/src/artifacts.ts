import { fromBase64 } from "@distilled.cloud/core/base64";
import { Crypto, type CryptoError, hex } from "@distilled.cloud/core/crypto";
import * as Effect from "effect/Effect";
import { AnthropicParseError, NotFound } from "./errors.ts";
import type { AnthropicOpContext, AnthropicOpError } from "./protocol.ts";
import {
  authorizeArtifactUpload,
  publishArtifactUploads,
  readArtifactFiles,
  uploadArtifactFile,
} from "./unstable-services/artifacts_mcp.ts";

export { createArtifactFromType, listArtifactFiles } from "./unstable-services/artifacts_mcp.ts";

export interface ReadArtifactFileInput {
  readonly slug: string;
  readonly path: string;
}

export interface ArtifactFileBody {
  readonly body: Uint8Array;
  readonly contentType: string;
}

export interface PublishArtifactFile {
  readonly path: string;
  readonly body: Uint8Array;
}

export interface PublishArtifactFilesInput {
  readonly slug: string;
  readonly baseVersion: string;
  readonly files: ReadonlyArray<PublishArtifactFile>;
  readonly remove?: ReadonlyArray<string> | undefined;
  readonly sharedLive?: string | undefined;
}

export interface PublishedArtifactFiles {
  readonly version: string;
}

const UPLOAD_CONCURRENCY = 8;

const unreadable = (cause: string) => new AnthropicParseError({ body: "[REDACTED]", cause });

export const readArtifactFile = (
  input: ReadArtifactFileInput,
): Effect.Effect<ArtifactFileBody, AnthropicOpError, AnthropicOpContext> =>
  Effect.gen(function* () {
    const { files, contents, missing } = yield* readArtifactFiles({
      slug: input.slug,
      paths: [input.path],
    });
    const file = files[0];
    if (file === undefined) {
      return yield* new NotFound({ message: missing ?? `No file is served at ${input.path}` });
    }
    const body = fromBase64(contents?.find(({ uri }) => uri === file.uri)?.blob ?? "");
    if (body === undefined || body.length !== file.size) {
      return yield* unreadable(`${input.path}: the answer does not hold the file's bytes`);
    }
    return { body, contentType: file.content_type };
  });

const uploadFiles = (slug: string, files: ReadonlyArray<PublishArtifactFile>) =>
  Effect.gen(function* () {
    const crypto = yield* Crypto;
    const hashed = yield* Effect.forEach(files, ({ path, body }) =>
      Effect.map(crypto.sha256(body), (digest) => ({ path, body, sha256: hex(digest) })),
    );
    const bySha = new Map(hashed.map((file) => [file.sha256, file]));
    if (bySha.size === 0) return [];
    const authorized = yield* authorizeArtifactUpload({
      slug,
      for_tool: "publish_files",
      files: [...bySha.values()].map(({ path, body, sha256 }) => ({
        name: path,
        size: body.length,
        sha256,
      })),
    });
    const uris = new Map(authorized.files.map(({ sha256, uri }) => [sha256, uri]));
    yield* Effect.forEach(
      authorized.files,
      ({ sha256, upload }) =>
        Effect.gen(function* () {
          const file = bySha.get(sha256);
          if (upload === undefined || file === undefined) return;
          const uploadId = upload.url.split("/api/artifacts/mcp/upload/")[1];
          if (uploadId === undefined || upload.method !== "PUT") {
            return yield* unreadable(
              `${file.path}: the upload is not a PUT to the artifacts server`,
            );
          }
          yield* uploadArtifactFile({
            upload_id: uploadId,
            xUploadToken: upload.headers.X_Upload_Token,
            body: file.body,
          });
        }),
      { concurrency: UPLOAD_CONCURRENCY, discard: true },
    );
    return yield* Effect.forEach(hashed, ({ path, sha256 }) => {
      const uri = uris.get(sha256);
      return uri === undefined
        ? Effect.fail(unreadable(`${path}: the answer names no uri for the file`))
        : Effect.succeed({ as: path, uri });
    });
  });

export const publishArtifactFiles = (
  input: PublishArtifactFilesInput,
): Effect.Effect<PublishedArtifactFiles, AnthropicOpError | CryptoError, AnthropicOpContext> =>
  Effect.gen(function* () {
    const files = yield* uploadFiles(input.slug, input.files);
    const { version } = yield* publishArtifactUploads({
      slug: input.slug,
      base_version: input.baseVersion,
      mode: "patch",
      files,
      ...(input.remove === undefined ? {} : { remove: [...input.remove] }),
      ...(input.sharedLive === undefined || input.sharedLive === "owner"
        ? {}
        : { shared_live: input.sharedLive }),
    });
    return { version };
  });
