/**
 * Live destination-tunnel check against a real macOS instance; runs only
 * when LIM_API_KEY is set. Creates one instance labelled
 * `owner=distilled-destination-tunnel-test` with a 5-minute inactivity
 * timeout, starts a tunnel for `localhost:19000` whose dialer echoes in
 * memory, connects to it from the guest with Python, and deletes the
 * instance.
 */

import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import { describe, expect, test } from "vitest";
import { instanceConnectionFor } from "../src/connections.ts";
import { CredentialsFromEnv } from "../src/credentials.ts";
import { openDestinationTunnel, type DialTarget } from "../src/destination-tunnel.ts";
import { createMacosInstance, deleteMacosInstance } from "../src/services/limrun.ts";
import { createExec, streamExecEvents } from "../src/services/macos.ts";

const ROUTE_PORT = 19000;

const platform = Layer.mergeAll(
  FetchHttpClient.layer,
  Socket.layerWebSocketConstructorGlobal,
  CredentialsFromEnv,
);

const echo = (target: DialTarget) =>
  Effect.gen(function* () {
    const bytes = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    const prefix = new TextEncoder().encode(`echo ${target.host}:${target.port} `);
    return {
      read: Stream.fromQueue(bytes),
      write: (chunk: Uint8Array) => Queue.offerAll(bytes, [prefix, chunk]).pipe(Effect.asVoid),
      end: Queue.end(bytes).pipe(Effect.asVoid),
    };
  });

const guestClient = `python3 -c '${[
  "import socket",
  `s = socket.create_connection(("127.0.0.1", ${ROUTE_PORT}), timeout=10)`,
  's.sendall(b"ping")',
  "s.shutdown(socket.SHUT_WR)",
  'data = b""',
  "chunk = s.recv(100)",
  "while chunk: data += chunk; chunk = s.recv(100)",
  "print(data.decode())",
].join("\n")}'`;

describe.skipIf(!process.env.LIM_API_KEY)("live destination tunnel", () => {
  test(
    "relays a guest connection to the client's dialer and back",
    () =>
      Effect.runPromise(
        Effect.acquireUseRelease(
          createMacosInstance({
            wait: true,
            metadata: { labels: { owner: "distilled-destination-tunnel-test" } },
            spec: { inactivityTimeout: "5m" },
          }),
          (instance) =>
            Effect.scoped(
              Effect.gen(function* () {
                const tunnel = yield* openDestinationTunnel({
                  selectors: [`localhost:${ROUTE_PORT}`],
                  dial: echo,
                });
                expect(tunnel.tunnelId).toMatch(/^tun-/);
                expect(tunnel.selectors[0]?.binds?.every((bind) => bind.status === "ok")).toBe(
                  true,
                );

                const refused = yield* Effect.flip(
                  openDestinationTunnel({ selectors: [`localhost:${ROUTE_PORT + 1}`], dial: echo }),
                );
                expect(refused._tag).toBe("DestinationTunnelRefused");

                const { execId } = yield* createExec({ command: "run", commandLine: guestClient });
                const stdout = yield* streamExecEvents({ execId }).pipe(
                  Stream.filter((event) => event._tag === "Stdout"),
                  Stream.map((event) => (event._tag === "Stdout" ? event.line : "")),
                  Stream.runCollect,
                );
                expect(stdout).toEqual([`echo localhost:${ROUTE_PORT} ping`]);
              }),
            ).pipe(Effect.provide(instanceConnectionFor(instance))),
          (instance) => deleteMacosInstance({ id: instance.metadata.id }).pipe(Effect.ignore),
        ).pipe(Effect.provide(platform)),
      ),
    120_000,
  );
});
