/**
 * Live port-forward check against a real macOS instance; runs only when
 * LIM_API_KEY is set. Creates one instance labelled
 * `owner=distilled-port-forward-test` with a 5-minute inactivity timeout,
 * serves a file with `python3 -m http.server` in the guest, reaches it
 * through `/port-forward`, and deletes the instance.
 */

import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Socket from "effect/socket/Socket";
import { describe, expect, test } from "vitest";
import { instanceConnectionFor } from "../src/connections.ts";
import { CredentialsFromEnv, instanceConnection } from "../src/credentials.ts";
import { connectGuestPort, openPortForward } from "../src/port-forward.ts";
import { createMacosInstance, deleteMacosInstance } from "../src/services/limrun.ts";
import { createExec } from "../src/services/macos.ts";

const GUEST_PORT = 18765;
const CLOSED_PORT = 18766;
const MARKER = "distilled-port-forward-ok";

const httpGet = (path: string) =>
  `GET ${path} HTTP/1.1\r\nHost: localhost:${GUEST_PORT}\r\nConnection: close\r\n\r\n`;

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

const platform = Layer.mergeAll(
  FetchHttpClient.layer,
  Socket.layerWebSocketConstructorGlobal,
  CredentialsFromEnv,
);

const withInstance = <A, E, R>(
  use: (instance: Effect.Success<ReturnType<typeof createMacosInstance>>) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    createMacosInstance({
      wait: true,
      metadata: { labels: { owner: "distilled-port-forward-test" } },
      spec: { inactivityTimeout: "5m" },
    }),
    use,
    (instance) => deleteMacosInstance({ id: instance.metadata.id }).pipe(Effect.ignore),
  );

const run = <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof platform>>) =>
  Effect.runPromise(effect.pipe(Effect.provide(platform)));

describe.skipIf(!process.env.LIM_API_KEY)("live port forward", () => {
  test(
    "reaches a guest HTTP server, refuses a closed port, and rejects a foreign token",
    () =>
      run(
        withInstance((instance) =>
          Effect.gen(function* () {
            const guest = instanceConnectionFor(instance);
            yield* createExec({
              command: "run",
              commandLine: `mkdir -p ~/pf && echo ${MARKER} > ~/pf/marker.txt && cd ~/pf && exec python3 -m http.server ${GUEST_PORT} --bind 127.0.0.1`,
            }).pipe(Effect.provide(guest));

            const response = yield* connectGuestPort({ port: GUEST_PORT }).pipe(
              Effect.flatMap((connection) => connection.exchange(httpGet("/marker.txt"))),
              Effect.scoped,
              Effect.retry({
                while: (error) => error._tag === "GuestPortRefused",
                schedule: Schedule.spaced("1 second"),
                times: 10,
              }),
              Effect.provide(guest),
            );
            expect(text(response)).toMatch(/^HTTP\/1\.0 200 OK\r\n/);
            expect(text(response)).toContain(`\r\n\r\n${MARKER}\n`);

            const both = yield* Effect.scoped(
              Effect.gen(function* () {
                const forward = yield* openPortForward({ port: GUEST_PORT });
                const first = yield* forward.connect;
                const second = yield* forward.connect;
                return yield* Effect.all(
                  [first.exchange(httpGet("/marker.txt")), second.exchange(httpGet("/missing"))],
                  { concurrency: 2 },
                );
              }),
            ).pipe(Effect.provide(guest));
            expect(text(both[0])).toContain(MARKER);
            expect(text(both[1])).toMatch(/^HTTP\/1\.0 404 /);

            const refused = yield* connectGuestPort({ port: CLOSED_PORT }).pipe(
              Effect.flatMap((connection) => connection.exchange(httpGet("/"))),
              Effect.scoped,
              Effect.provide(guest),
              Effect.flip,
            );
            expect(refused._tag).toBe("GuestPortRefused");

            const invalid = yield* connectGuestPort({ port: 0 }).pipe(
              Effect.scoped,
              Effect.provide(guest),
              Effect.flip,
            );
            expect(invalid._tag).toBe("InvalidInput");

            const rejected = yield* connectGuestPort({ port: GUEST_PORT }).pipe(
              Effect.scoped,
              Effect.provide(
                instanceConnection({
                  apiUrl: instance.status.apiUrl ?? "",
                  token: Redacted.make("not-this-instances-token"),
                }),
              ),
              Effect.flip,
            );
            expect(rejected._tag).toBe("InstanceTokenRejected");
          }),
        ),
      ),
    120_000,
  );
});
