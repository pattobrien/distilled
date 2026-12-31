import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type { HerdrConnection } from "../src/index.ts";
import { layer } from "../src/unix-socket.ts";

export interface Client {
  readonly id: string;
  readonly request: Readonly<Record<string, unknown>>;
  readonly send: (...messages: ReadonlyArray<object | string>) => Effect.Effect<void>;
  readonly write: (bytes: Uint8Array) => Effect.Effect<void>;
  readonly close: Effect.Effect<void>;
  readonly closed: Effect.Effect<void>;
}

export const scriptedServer = Effect.gen(function* () {
  const clients = yield* Queue.unbounded<Client>();
  const accepted: Array<net.Socket> = [];
  const directory = yield* Effect.acquireRelease(
    Effect.sync(() => fs.mkdtempSync(path.join(os.tmpdir(), "herdr-"))),
    (created) => Effect.sync(() => fs.rmSync(created, { recursive: true })),
  );
  const socketPath = path.join(directory, "herdr.sock");
  const accept = (socket: net.Socket): void => {
    accepted.push(socket);
    const closed = Deferred.makeUnsafe<void>();
    let received = "";
    const read = (chunk: Buffer): void => {
      received += chunk.toString("utf8");
      const end = received.indexOf("\n");
      if (end === -1) return;
      socket.off("data", read);
      socket.resume();
      const request = JSON.parse(received.slice(0, end));
      const write = (bytes: Uint8Array | string) =>
        Effect.callback<void>((resume) => {
          socket.write(bytes, () => resume(Effect.void));
        });
      Queue.offerUnsafe(clients, {
        id: request.id,
        request,
        send: (...messages) =>
          write(
            messages
              .map((message) => (typeof message === "string" ? message : JSON.stringify(message)))
              .map((line) => `${line}\n`)
              .join(""),
          ),
        write,
        close: Effect.sync(() => socket.end()),
        closed: Deferred.await(closed),
      });
    };
    socket.on("data", read);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => Deferred.doneUnsafe(closed, Effect.void));
  };
  yield* Effect.acquireRelease(
    Effect.callback<net.Server>((resume) => {
      const server = net.createServer(accept);
      server.listen(socketPath, () => resume(Effect.succeed(server)));
    }),
    (server) =>
      Effect.callback<void>((resume) => {
        for (const socket of accepted) socket.destroy();
        server.close(() => resume(Effect.void));
      }),
  );
  return {
    socketPath,
    next: Queue.take(clients),
    connections: () => accepted.length,
    provide: <A, E, R>(
      effect: Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E, Exclude<R, HerdrConnection>> =>
      Effect.provide(effect, layer({ socketPath })).pipe(
        Effect.catchTag("ConfigError", Effect.die),
      ),
  };
});
