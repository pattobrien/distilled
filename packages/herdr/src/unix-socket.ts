import { ConfigError, get } from "@distilled.cloud/core/config";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HerdrConnection } from "./connection.ts";

export type Config =
  | { readonly socketPath: string; readonly session?: never }
  | { readonly session: string; readonly socketPath?: never };

const DEFAULT_SESSION = "default";
const SESSION_NAME = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,64}$/;

const configDir: Effect.Effect<string, ConfigError> = /*@__PURE__*/ Effect.gen(function* () {
  const xdg = yield* get("XDG_CONFIG_HOME");
  if (xdg !== undefined) return `${xdg}/herdr`;
  const home = yield* get("HOME");
  if (home !== undefined) return `${home}/.config/herdr`;
  return yield* new ConfigError({
    key: "HOME",
    message: "herdr's configuration directory needs XDG_CONFIG_HOME or HOME",
  });
});

const atPath = (socketPath: string, key?: string): Effect.Effect<string, ConfigError> =>
  socketPath === ""
    ? Effect.fail(new ConfigError({ key, message: "herdr's socket path is empty" }))
    : Effect.succeed(socketPath);

const ofSession = (session: string, key?: string): Effect.Effect<string, ConfigError> =>
  SESSION_NAME.test(session)
    ? Effect.map(configDir, (dir) =>
        session === DEFAULT_SESSION ? `${dir}/herdr.sock` : `${dir}/sessions/${session}/herdr.sock`,
      )
    : Effect.fail(
        new ConfigError({
          key,
          message: `"${session}" is not a herdr session name: use 1 to 64 of A-Z a-z 0-9 . _ - and neither . nor ..`,
        }),
      );

const fromEnvironment: Effect.Effect<string, ConfigError> = /*@__PURE__*/ Effect.gen(function* () {
  const socketPath = yield* get("HERDR_SOCKET_PATH");
  if (socketPath !== undefined) return yield* atPath(socketPath, "HERDR_SOCKET_PATH");
  return yield* ofSession((yield* get("HERDR_SESSION")) ?? DEFAULT_SESSION, "HERDR_SESSION");
});

const resolve = (config: Config | undefined): Effect.Effect<string, ConfigError> => {
  if (config?.socketPath !== undefined) return atPath(config.socketPath);
  if (config?.session !== undefined) return ofSession(config.session);
  return fromEnvironment;
};

export const layer = (config?: Config): Layer.Layer<HerdrConnection, ConfigError> =>
  Layer.effect(
    HerdrConnection,
    Effect.map(resolve(config), (socketPath) => ({
      socketPath,
      socket: NodeSocket.makeNet({ path: socketPath }),
    })),
  );
