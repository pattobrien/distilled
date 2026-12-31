import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import { expect, test } from "vitest";
import * as Duplex from "../src/duplex.ts";
import * as S from "../src/schema-lite.ts";

const openOn = Effect.fnUntraced(function* (socket: Socket.Socket, maxMessageBytes?: number) {
  return yield* Duplex.open<string>({
    events: [{ type: "said", input: S.Struct({ text: S.String }) }],
    wire: Duplex.jsonRpc({ onUnreadable: () => "unreadable" }),
    transport: yield* Duplex.lineTransport(socket, {
      onError: ({ reason }) => (reason._tag === "SocketCloseError" ? reason.message : reason._tag),
      maxMessageBytes,
    }),
    onInvalid: () => "invalid",
    onClosed: () => "closed",
    onOverflow: () => "overflow",
  });
});

/** A connection over a stream pair, as a caller would hand one in. */
const connect = Effect.gen(function* () {
  const inbound = new TransformStream<Uint8Array, Uint8Array>();
  const sent: string[] = [];
  const socket = yield* Socket.fromTransformStream(
    Effect.succeed({
      readable: inbound.readable,
      writable: new WritableStream<Uint8Array>({
        write: (chunk) => void sent.push(new TextDecoder().decode(chunk)),
      }),
    }),
  );
  const connection = yield* openOn(socket);
  const peer = inbound.writable.getWriter();
  return {
    connection,
    sent,
    peer,
    say: (bytes: Uint8Array | string) =>
      Effect.promise(() =>
        peer.write(typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes),
      ),
  };
});

const run = <A, E>(effect: Effect.Effect<A, E, any>) =>
  Effect.runPromise(effect.pipe(Effect.scoped, Effect.timeout("4 seconds")) as Effect.Effect<A, E>);

const said = (text: string) => JSON.stringify({ jsonrpc: "2.0", method: "said", params: { text } });

test("lines arrive whole, however the bytes are cut, until a clean end", () =>
  run(
    Effect.gen(function* () {
      const { connection, peer, say } = yield* connect;
      const reader = yield* Effect.forkChild(Stream.runCollect(connection.events("said")));
      const bytes = new TextEncoder().encode(`${said("héllo ✓")}\r\n\n${said("two")}\n`);
      for (const byte of bytes) yield* say(new Uint8Array([byte]));
      yield* say(`${said("three")}\n${said("four")}\n${said("no newline at the end")}`);
      yield* Effect.promise(() => peer.close());
      expect(yield* Fiber.join(reader)).toEqual(
        ["héllo ✓", "two", "three", "four", "no newline at the end"].map((text) => ({ text })),
      );
    }),
  ));

test("each message is sent as one line, and a request gets its reply", () =>
  run(
    Effect.gen(function* () {
      const { connection, sent, say } = yield* connect;
      yield* connection.notify("note", { text: "a\nb" });
      expect(sent.join("")).toBe('{"jsonrpc":"2.0","method":"note","params":{"text":"a\\nb"}}\n');
      const reply = yield* Effect.forkChild(connection.request("ask", null));
      yield* say('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n');
      expect(yield* Fiber.join(reply)).toEqual({ _tag: "Success", value: { ok: true } });
    }),
  ));

test("a broken connection fails what waits, and a clean end closes it", () =>
  run(
    Effect.gen(function* () {
      for (const [end, failure] of [
        [(peer: WritableStreamDefaultWriter) => peer.abort(new Error("reset")), "SocketReadError"],
        [(peer: WritableStreamDefaultWriter) => peer.close(), "closed"],
      ] as const) {
        const { connection, peer } = yield* connect;
        const reply = yield* Effect.forkChild(Effect.flip(connection.request("ask", null)));
        yield* Effect.sleep(10);
        yield* Effect.promise(() => end(peer));
        expect(yield* Fiber.join(reply)).toBe(failure);
      }
    }),
  ));

/** A connection over the stdio of a process: a stream that can fail, and a sink. */
const spawn = Effect.fnUntraced(function* (
  onWrite: (line: string) => Effect.Effect<void, string> = () => Effect.void,
) {
  const stdout = yield* Queue.unbounded<Uint8Array, string | Cause.Done>();
  const stdinEnded = yield* Deferred.make<void>();
  const written: string[] = [];
  const connection = yield* openOn(
    Duplex.socketFromStreams({
      readable: Stream.fromQueue(stdout),
      writable: Sink.forEach((bytes: Uint8Array) => {
        const line = new TextDecoder().decode(bytes);
        return Effect.andThen(
          onWrite(line),
          Effect.sync(() => written.push(line)),
        );
      }).pipe(Sink.ensuring(Deferred.succeed(stdinEnded, undefined))),
    }),
  );
  const say = (text: string) => Queue.offer(stdout, new TextEncoder().encode(text));
  return { connection, stdout, stdinEnded, written, say };
});

test("a stream and a sink carry a connection until the stream ends", () =>
  run(
    Effect.gen(function* () {
      const { connection, stdout, stdinEnded, written, say } = yield* spawn();
      const reader = yield* Effect.forkChild(Stream.runCollect(connection.events("said")));
      const reply = yield* Effect.forkChild(connection.request("ask", null));
      yield* Effect.sleep(10);
      yield* say(said("one").slice(0, 9));
      yield* say(`${said("one").slice(9)}\n{"jsonrpc":"2.0","id":1,"result":true}\n${said("two")}`);
      expect(yield* Fiber.join(reply)).toEqual({ _tag: "Success", value: true });
      expect(written).toEqual(['{"jsonrpc":"2.0","id":1,"method":"ask"}\n']);
      yield* Queue.end(stdout);
      expect(yield* Fiber.join(reader)).toEqual([{ text: "one" }, { text: "two" }]);
      expect(yield* Effect.flip(connection.notify("late", null))).toBe("closed");
      yield* Deferred.await(stdinEnded);
    }),
  ));

test("a stream that fails, and a sink that does, fail the connection's calls", () =>
  run(
    Effect.gen(function* () {
      const reading = yield* spawn();
      const reply = yield* Effect.forkChild(Effect.flip(reading.connection.request("ask", null)));
      yield* Queue.fail(reading.stdout, "reset");
      expect(yield* Fiber.join(reply)).toBe("SocketReadError");
      const writing = yield* spawn(() => Effect.fail("EPIPE"));
      expect(yield* Effect.flip(writing.connection.notify("note", null))).toBe("SocketWriteError");
      expect(yield* Effect.flip(writing.connection.notify("note", null))).toBe("SocketWriteError");
    }),
  ));

test("a write waits for the sink, and closing waits for the write", () =>
  run(
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>();
      const scope = yield* Scope.make();
      const { connection, written } = yield* Scope.provide(
        spawn(() => Deferred.await(ready)),
        scope,
      );
      const note = yield* Effect.forkChild(connection.notify("note", null));
      yield* Effect.sleep(10);
      expect(note.pollUnsafe()).toBeUndefined();
      const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void));
      yield* Effect.sleep(10);
      expect(closing.pollUnsafe()).toBeUndefined();
      yield* Deferred.succeed(ready, undefined);
      yield* Fiber.join(note);
      yield* Fiber.join(closing);
      expect(written).toHaveLength(1);
    }),
  ));

test("a line that never ends closes the connection at the limit, after the lines before it", () =>
  run(
    Effect.gen(function* () {
      let pulls = 0;
      let closed: unknown;
      const endless = new TextEncoder().encode("x".repeat(10));
      const socket = Socket.make({
        reader: Effect.succeed({
          pull: Effect.sync(() => {
            pulls += 1;
            return pulls === 1
              ? [new TextEncoder().encode(`${said("one")}\n${said("two")}\nxxxx`)]
              : [endless, endless];
          }),
          upgrade: Socket.SocketUpgradeError.unsupported,
        }),
        writer: Effect.succeed({
          write: (chunk) => Effect.sync(() => void (closed = chunk)),
          writeAll: () => Effect.void,
        }),
      });
      const { events, request } = yield* openOn(socket, 100);
      const seen: unknown[] = [];
      expect(
        yield* Effect.flip(
          Stream.runForEach(events("said"), (event) => Effect.sync(() => seen.push(event))),
        ),
      ).toBe("1009: a message is larger than 100 bytes");
      expect(seen).toEqual([{ text: "one" }, { text: "two" }]);
      expect(yield* Effect.flip(request("ask", null))).toMatch(/^1009/);
      expect(pulls).toBe(6);
      expect(closed).toBeInstanceOf(Socket.CloseEvent);
    }),
  ));

test("a line as long as the limit is read, however its bytes are cut", () =>
  run(
    Effect.gen(function* () {
      const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
      const line = said("héllo ✓");
      const bytes = new TextEncoder().encode(`${line}\n${line}\n`);
      const socket = Duplex.socketFromStreams({
        readable: Stream.fromQueue(stdout),
        writable: Sink.drain,
      });
      const { events } = yield* openOn(socket, new TextEncoder().encode(line).length);
      for (const byte of bytes) yield* Queue.offer(stdout, new Uint8Array([byte]));
      yield* Queue.offer(stdout, bytes);
      yield* Queue.end(stdout);
      expect(yield* Stream.runCollect(events("said"))).toHaveLength(4);
    }),
  ));
