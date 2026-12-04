import * as Effect from "effect/Effect";
import { expect, test } from "vitest";
import { decodeProcessEvent, decodeWatchDirEvent } from "../src/stream-events.ts";

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.result(effect));

test("decodeProcessEvent decodes each oneof case", async () => {
  expect(await Effect.runPromise(decodeProcessEvent({ event: { start: { pid: 42 } } }))).toEqual({
    _tag: "Start",
    pid: 42,
  });
  const oops = new TextEncoder().encode("oops");
  expect(
    await Effect.runPromise(decodeProcessEvent({ event: { data: { stderr: oops } } })),
  ).toEqual({ _tag: "Stderr", data: oops });
  expect(
    await Effect.runPromise(
      decodeProcessEvent({
        event: { end: { exitCode: 3, exited: true, status: "exit status 3" } },
      }),
    ),
  ).toEqual({ _tag: "End", exitCode: 3, exited: true, status: "exit status 3" });
  expect(await Effect.runPromise(decodeProcessEvent({ event: { keepalive: {} } }))).toEqual({
    _tag: "KeepAlive",
  });
  const missing = await run(decodeProcessEvent({}));
  expect(missing._tag === "Failure" && missing.failure._tag).toBe("E2BParseError");
});

test("decodeWatchDirEvent decodes filesystem events", async () => {
  expect(
    await Effect.runPromise(
      decodeWatchDirEvent({ filesystem: { name: "a.txt", type: "EVENT_TYPE_CREATE" } }),
    ),
  ).toEqual({ _tag: "Filesystem", name: "a.txt", type: "EVENT_TYPE_CREATE" });
  expect(await Effect.runPromise(decodeWatchDirEvent({ start: {} }))).toEqual({ _tag: "Start" });
  const unknown = await run(decodeWatchDirEvent({}));
  expect(unknown._tag === "Failure" && unknown.failure._tag).toBe("E2BParseError");
});
