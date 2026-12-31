import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import { describe, expect, test } from "vitest";
import { HerdrConnection } from "../src/index.ts";
import { type Config, layer } from "../src/unix-socket.ts";

const socketPath = (config: Config | undefined, env: Readonly<Record<string, string>>) =>
  Effect.map(HerdrConnection, (connection) => connection.socketPath).pipe(
    Effect.provide(layer(config)),
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromEnv({ env: { HOME: "/home/a", ...env } }),
    ),
  );

const inherited = { HERDR_SOCKET_PATH: "/run/inherited.sock", HERDR_SESSION: "inherited" };

describe("the socket path", () => {
  test.each<{
    readonly from: string;
    readonly config?: Config;
    readonly env: Readonly<Record<string, string>>;
    readonly path: string;
  }>([
    { from: "the default session", env: {}, path: "/home/a/.config/herdr/herdr.sock" },
    {
      from: "XDG_CONFIG_HOME",
      env: { XDG_CONFIG_HOME: "/xdg" },
      path: "/xdg/herdr/herdr.sock",
    },
    {
      from: "HERDR_SESSION",
      env: { HERDR_SESSION: "work" },
      path: "/home/a/.config/herdr/sessions/work/herdr.sock",
    },
    {
      from: "HERDR_SESSION naming the default session",
      env: { HERDR_SESSION: "default" },
      path: "/home/a/.config/herdr/herdr.sock",
    },
    { from: "HERDR_SOCKET_PATH", env: inherited, path: "/run/inherited.sock" },
    {
      from: "a given session",
      config: { session: "mine" },
      env: inherited,
      path: "/home/a/.config/herdr/sessions/mine/herdr.sock",
    },
    {
      from: "a given path",
      config: { socketPath: "/run/mine.sock" },
      env: inherited,
      path: "/run/mine.sock",
    },
  ])("comes from $from", async ({ config, env, path }) => {
    expect(await Effect.runPromise(socketPath(config, env))).toBe(path);
  });

  test.each<{ readonly config?: Config; readonly env: Readonly<Record<string, string>> }>([
    { config: { session: "../other" }, env: {} },
    { config: { session: ".." }, env: {} },
    { config: { session: "" }, env: {} },
    { config: { session: "a".repeat(65) }, env: {} },
    { config: { socketPath: "" }, env: {} },
    { env: { HERDR_SESSION: "a/b" } },
  ])("fails when the layer is built for %j", async ({ config, env }) => {
    expect(await Effect.runPromise(Effect.flip(socketPath(config, env)))).toMatchObject({
      _tag: "ConfigError",
    });
  });
});
