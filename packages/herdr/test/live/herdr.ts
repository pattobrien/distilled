import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as ResponseValidation from "@distilled.cloud/core/response-validation";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import { type HerdrConnection, ping } from "../../src/index.ts";
import { layer } from "../../src/unix-socket.ts";

const SESSION = "sdk";

const often = Schedule.spaced("20 millis");

const eventually = (expected: string, holds: () => boolean): Effect.Effect<void, Error> =>
  Effect.sync(holds).pipe(
    Effect.repeat({ until: (held) => held, schedule: often }),
    Effect.timeoutOrElse({
      duration: "5 seconds",
      orElse: () => Effect.fail(new Error(`still waiting for ${expected}`)),
    }),
    Effect.asVoid,
  );

const temporaryDirectory = Effect.acquireRelease(
  Effect.sync(() => fs.mkdtempSync(path.join(os.tmpdir(), "herdr-"))),
  (created) => Effect.sync(() => fs.rmSync(created, { recursive: true })),
);

const running = (
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
) =>
  Effect.acquireRelease(
    Effect.callback<{ readonly stop: () => void; readonly exited: Deferred.Deferred<void> }, Error>(
      (resume) => {
        const exited = Deferred.makeUnsafe<void>();
        const child = spawn(command, args, { ...options, stdio: "ignore" });
        child.once("error", (error) => resume(Effect.fail(error)));
        child.once("spawn", () => resume(Effect.succeed({ stop: () => child.kill(), exited })));
        child.once("exit", () => Deferred.doneUnsafe(exited, Effect.void));
      },
    ),
    ({ exited, stop }) => Effect.andThen(Effect.sync(stop), Deferred.await(exited)),
  );

export const herdr = Effect.gen(function* () {
  const directory = yield* temporaryDirectory;
  const own = {
    HOME: directory,
    XDG_CONFIG_HOME: path.join(directory, "c"),
    XDG_STATE_HOME: path.join(directory, "s"),
  };
  const configDirectory = path.join(own.XDG_CONFIG_HOME, "herdr");
  const sessionDirectory = path.join(configDirectory, "sessions", SESSION);
  fs.mkdirSync(configDirectory, { recursive: true });
  fs.writeFileSync(
    path.join(configDirectory, "config.toml"),
    "[update]\nversion_check = false\nmanifest_check = false\n",
  );

  const { exited } = yield* running("herdr", ["--session", SESSION, "server"], {
    cwd: directory,
    env: { ...own, PATH: process.env.PATH, SHELL: "/bin/sh", TERM: "xterm-256color" },
  });

  const provide = <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, Exclude<R, HerdrConnection>> =>
    effect.pipe(
      Effect.provide(Layer.merge(layer({ session: SESSION }), ResponseValidation.strict)),
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: own })),
      Effect.catchTag("ConfigError", Effect.die),
    );

  const log = () => fs.readFileSync(path.join(sessionDirectory, "herdr-server.log"), "utf8");
  const hasLogged = (...fields: ReadonlyArray<string>) =>
    log()
      .split("\n")
      .some((line) => fields.every((field) => line.includes(field)));

  yield* provide(ping({})).pipe(
    Effect.retry({ while: ({ _tag }) => _tag === "HerdrConnectFailed", schedule: often }),
    Effect.raceFirst(
      Effect.andThen(
        Deferred.await(exited),
        Effect.suspend(() => Effect.fail(new Error(`herdr did not start:\n${log()}`))),
      ),
    ),
  );

  return {
    provide,
    exited: Deferred.await(exited),
    hasLogged,
    logs: (...fields: ReadonlyArray<string>) =>
      eventually(`herdr to log ${fields.join(" ")}`, () => hasLogged(...fields)),
    sshAgent: () => fs.readlinkSync(path.join(sessionDirectory, "herdr.sock.agent")),
    dropsSshAgent: (socketPath: string) =>
      eventually(
        `herdr to drop ${socketPath}`,
        () => fs.readlinkSync(path.join(sessionDirectory, "herdr.sock.agent")) !== socketPath,
      ),
  };
});

export const sshAgent = Effect.gen(function* () {
  const directory = yield* temporaryDirectory;
  const socketPath = path.join(directory, "agent.sock");
  yield* running("ssh-agent", ["-D", "-a", socketPath], { cwd: directory, env: process.env });
  yield* eventually("ssh-agent to listen", () => fs.existsSync(socketPath));
  return socketPath;
});
