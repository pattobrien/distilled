import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { E2BParseError } from "./errors.ts";
import type { EntryInfo, EventType, WatchDirResponse } from "./services/filesystem.ts";
import type { ConnectResponse } from "./services/process.ts";

/** A `process.startProcess` or `process.connectProcess` event. */
export type ProcessStreamEvent =
  | { readonly _tag: "Start"; readonly pid: number }
  | { readonly _tag: "Stdout"; readonly data: Uint8Array }
  | { readonly _tag: "Stderr"; readonly data: Uint8Array }
  | { readonly _tag: "Pty"; readonly data: Uint8Array }
  | {
      readonly _tag: "End";
      readonly exitCode: number;
      readonly exited: boolean;
      readonly status: string;
      readonly error?: string;
    }
  | { readonly _tag: "KeepAlive" };

/** A `filesystem.watchDir` event. */
export type WatchDirEvent =
  | { readonly _tag: "Start" }
  | {
      readonly _tag: "Filesystem";
      readonly name: string;
      readonly type: EventType;
      readonly entry?: EntryInfo;
    }
  | { readonly _tag: "KeepAlive" };

export const decodeProcessEvent = (
  message: ConnectResponse,
): Effect.Effect<ProcessStreamEvent, E2BParseError> => {
  const event = message.event;
  if (event === undefined) {
    return Effect.fail(new E2BParseError({ body: message, cause: "missing event" }));
  }
  if (event.start !== undefined) return Effect.succeed({ _tag: "Start", pid: event.start.pid });
  if (event.data !== undefined) {
    const { stdout, stderr, pty } = event.data;
    if (stdout !== undefined) return Effect.succeed({ _tag: "Stdout", data: stdout });
    if (stderr !== undefined) return Effect.succeed({ _tag: "Stderr", data: stderr });
    if (pty !== undefined) return Effect.succeed({ _tag: "Pty", data: pty });
    return Effect.succeed({ _tag: "Stdout", data: new Uint8Array(0) });
  }
  if (event.end !== undefined) {
    const { exitCode, exited, status, error } = event.end;
    return Effect.succeed({
      _tag: "End",
      exitCode,
      exited,
      status,
      ...(error === undefined ? {} : { error }),
    });
  }
  if (event.keepalive !== undefined) return Effect.succeed({ _tag: "KeepAlive" });
  return Effect.fail(new E2BParseError({ body: message, cause: "unknown process event" }));
};

export const decodeWatchDirEvent = (
  message: WatchDirResponse,
): Effect.Effect<WatchDirEvent, E2BParseError> => {
  if (message.start !== undefined) return Effect.succeed({ _tag: "Start" });
  if (message.keepalive !== undefined) return Effect.succeed({ _tag: "KeepAlive" });
  if (message.filesystem !== undefined) {
    const { name, type, entry } = message.filesystem;
    return Effect.succeed({
      _tag: "Filesystem",
      name,
      type,
      ...(entry === undefined ? {} : { entry }),
    });
  }
  return Effect.fail(new E2BParseError({ body: message, cause: "unknown watch event" }));
};

/** `process.startProcess.stream(...)` or `process.connectProcess.stream(...)` as {@link ProcessStreamEvent}s. */
export const processEvents = <E, R>(
  messages: Stream.Stream<ConnectResponse, E, R>,
): Stream.Stream<ProcessStreamEvent, E | E2BParseError, R> =>
  Stream.mapEffect(messages, decodeProcessEvent);

/** `filesystem.watchDir.stream(...)` as {@link WatchDirEvent}s. */
export const watchDirEvents = <E, R>(
  messages: Stream.Stream<WatchDirResponse, E, R>,
): Stream.Stream<WatchDirEvent, E | E2BParseError, R> =>
  Stream.mapEffect(messages, decodeWatchDirEvent);
