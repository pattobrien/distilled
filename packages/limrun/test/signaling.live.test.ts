/**
 * Live signaling check against a real macOS instance; runs only when
 * LIM_API_KEY is set. Creates one instance labelled
 * `owner=distilled-signaling-test` with a 5-minute inactivity timeout, drives
 * its agent over `/signaling`, reaches the SSH server it enables through a
 * port forward, and deletes the instance.
 */

import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import { describe, expect, test } from "vitest";
import { instanceConnectionFor } from "../src/connections.ts";
import { CredentialsFromEnv } from "../src/credentials.ts";
import { connectGuestPort } from "../src/port-forward.ts";
import { createMacosInstance, deleteMacosInstance } from "../src/services/limrun.ts";
import { openSignaling } from "../src/signaling.ts";

const PUBLIC_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGVQQYAOI+HgWKt63u7+fM0ZhePxX9uuPFhJL/75ozfU distilled-test";

const platform = Layer.mergeAll(
  FetchHttpClient.layer,
  Socket.layerWebSocketConstructorGlobal,
  CredentialsFromEnv,
);

describe.skipIf(!process.env.LIM_API_KEY)("live signaling", () => {
  test(
    "drives the instance's agent and reaches the SSH server it enables",
    () =>
      Effect.runPromise(
        Effect.acquireUseRelease(
          createMacosInstance({
            wait: true,
            metadata: { labels: { owner: "distilled-signaling-test" } },
            spec: { inactivityTimeout: "5m" },
          }),
          (instance) =>
            Effect.scoped(
              Effect.gen(function* () {
                const signaling = yield* openSignaling();

                const refused = yield* Effect.flip(signaling.enableSsh("not a key"));
                expect(refused._tag).toBe("SignalingRequestFailed");

                const ssh = yield* signaling.enableSsh(PUBLIC_KEY);
                expect(ssh).toEqual({ user: "limrun", port: 22 });

                const shot = yield* signaling.screenshot;
                expect([shot.jpeg[0], shot.jpeg[1]]).toEqual([0xff, 0xd8]);
                expect(shot.width).toBeGreaterThan(0);

                const apps = yield* signaling.listApps;
                expect(apps.some((app) => app.bundleId === "com.apple.TextEdit")).toBe(true);

                const launched = yield* signaling.launchApp("com.apple.TextEdit");
                expect(launched.pid).toBeGreaterThan(0);
                const missing = yield* Effect.flip(signaling.launchApp("com.example.missing"));
                expect(missing._tag).toBe("SignalingRequestFailed");

                yield* signaling.tap({ x: 10, y: 10 });
                yield* signaling.typeText("distilled");
                yield* signaling.pressKey("a", ["command"]);
                yield* signaling.scroll({ dy: 10 });
                yield* signaling.drag({ x: 1, y: 1 }, { x: 2, y: 2 });
                yield* signaling.keepAlive;
                expect(typeof (yield* signaling.appLogTail("com.apple.TextEdit", 5))).toBe(
                  "string",
                );
                yield* signaling.terminateApp("com.apple.TextEdit");

                const captureId = yield* signaling.startEventCapture();
                expect(captureId).toMatch(/^event-/);
                yield* signaling.stopEventCapture;
                const noCapture = yield* Effect.flip(signaling.stopAppLogCapture);
                expect(noCapture._tag).toBe("SignalingRequestFailed");

                const recordingId = yield* signaling.startSpeakerRecording();
                expect(yield* signaling.stopSpeakerRecording(recordingId)).toBe(recordingId);

                const sshd = yield* connectGuestPort({ port: ssh.port });
                yield* sshd.write("SSH-2.0-distilled\r\n");
                const banner = yield* Stream.runHead(sshd.read);
                expect(
                  new TextDecoder().decode(
                    banner._tag === "Some" ? banner.value : new Uint8Array(),
                  ),
                ).toMatch(/^SSH-2\.0-/);
              }),
            ).pipe(Effect.provide(instanceConnectionFor(instance))),
          (instance) => deleteMacosInstance({ id: instance.metadata.id }).pipe(Effect.ignore),
        ).pipe(Effect.provide(platform)),
      ),
    120_000,
  );
});
