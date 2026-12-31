import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { describe, expect, test } from "vitest";
import * as Herdr from "../../src/index.ts";
import { herdr, sshAgent } from "./herdr.ts";

const scenario = <E>(
  name: string,
  body: (
    server: Effect.Success<typeof herdr>,
  ) => Effect.Effect<void, E, Herdr.HerdrConnection | Scope.Scope>,
): void =>
  test(name, () =>
    Effect.runPromise(
      Effect.scoped(Effect.flatMap(herdr, (server) => server.provide(body(server)))),
    ),
  );

const labels = (events: Iterable<Herdr.HerdrEvent>): ReadonlyArray<string> =>
  Array.from(events).flatMap((event) =>
    event.event === "workspace_renamed" ? [event.data.label] : [],
  );

describe("a call", () => {
  scenario("ping reports the herdr this SDK was generated from", () =>
    Effect.gen(function* () {
      expect(yield* Herdr.ping({})).toMatchObject({
        type: "pong",
        version: "0.9.5",
        protocol: 22,
      });
    }),
  );

  scenario("a created workspace is listed", () =>
    Effect.gen(function* () {
      const { workspace } = yield* Herdr.workspaceCreate({ label: "orders" });
      const { workspaces } = yield* Herdr.workspaceList({});
      expect(workspaces).toContainEqual(
        expect.objectContaining({ workspace_id: workspace.workspace_id, label: "orders" }),
      );
    }),
  );

  scenario("an unknown workspace fails with WorkspaceNotFound", () =>
    Effect.gen(function* () {
      const failure = yield* Effect.flip(Herdr.workspaceGet({ workspace_id: "missing" }));
      expect(failure).toMatchObject({
        _tag: "WorkspaceNotFound",
        message: "workspace missing not found",
      });
    }),
  );

  scenario("a hundred calls at once each get their own answer", () =>
    Effect.gen(function* () {
      const created = yield* Effect.forEach(["a", "b", "c", "d"], (label) =>
        Herdr.workspaceCreate({ label }),
      );
      const asked = Array.from({ length: 25 }, () =>
        created.map(({ workspace }) => workspace),
      ).flat();
      const answered = yield* Effect.forEach(
        asked,
        ({ workspace_id }) => Herdr.workspaceGet({ workspace_id }),
        { concurrency: "unbounded" },
      );
      expect(answered).toHaveLength(100);
      expect(answered.map(({ workspace }) => workspace.label)).toEqual(
        asked.map(({ label }) => label),
      );
    }),
  );

  scenario("interrupting a waiting call closes its connection", (server) =>
    Effect.gen(function* () {
      const { root_pane } = yield* Herdr.workspaceCreate({ label: "quiet" });
      const waiting = yield* Effect.forkScoped(
        Herdr.paneWaitForOutput({
          pane_id: root_pane.pane_id,
          source: "recent",
          match: { type: "substring", value: "never printed" },
        }),
      );
      yield* server.logs("api.wait.start", root_pane.pane_id);
      yield* Effect.sleep("300 millis");
      expect(server.hasLogged("api.wait.complete")).toBe(false);

      yield* Fiber.interrupt(waiting);

      expect(Exit.hasInterrupts(yield* Fiber.await(waiting))).toBe(true);
      yield* server.logs("api.wait.complete", "client_disconnected", root_pane.pane_id);
      expect(yield* Herdr.ping({})).toMatchObject({ type: "pong" });
    }),
  );
});

describe("a subscription", () => {
  scenario("confirms, then delivers events in the order they happened", () =>
    Effect.gen(function* () {
      const { workspace } = yield* Herdr.workspaceCreate({ label: "first" });
      const rename = (label: string) =>
        Herdr.workspaceRename({ workspace_id: workspace.workspace_id, label });

      const { events, type } = yield* Herdr.eventsSubscribe({
        subscriptions: [{ type: "workspace.renamed" }],
      });
      expect(type).toBe("subscription_started");

      yield* Effect.forEach(["a", "b", "c"], rename);
      expect(labels(yield* Stream.runCollect(Stream.take(events, 2)))).toEqual(["a", "b"]);
      yield* Effect.forEach(["d", "e"], rename);
      expect(labels(yield* Stream.runCollect(Stream.take(events, 3)))).toEqual(["c", "d", "e"]);
    }),
  );

  scenario("loses no event to an interrupted read", () =>
    Effect.gen(function* () {
      const { workspace } = yield* Herdr.workspaceCreate({ label: "first" });
      const { events } = yield* Herdr.eventsSubscribe({
        subscriptions: [{ type: "workspace.renamed" }],
      });
      expect(
        yield* Stream.runHead(events).pipe(Effect.timeout("200 millis"), Effect.flip),
      ).toMatchObject({ _tag: "TimeoutError" });
      yield* Herdr.workspaceRename({ workspace_id: workspace.workspace_id, label: "late" });
      expect(labels(yield* Stream.runCollect(Stream.take(events, 1)))).toEqual(["late"]);
    }),
  );

  scenario("to a pane that does not exist is refused before any event is read", () =>
    Effect.gen(function* () {
      const failure = yield* Effect.flip(
        Herdr.eventsSubscribe({
          subscriptions: [{ type: "pane.agent_status_changed", pane_id: "missing" }],
        }),
      );
      expect(failure).toMatchObject({ _tag: "PaneNotFound", message: "pane missing not found" });
    }),
  );

  scenario("closes its connection with its scope", (server) =>
    Effect.gen(function* () {
      yield* Effect.scoped(Herdr.eventsSubscribe({ subscriptions: [{ type: "tab.created" }] }));
      yield* server.logs("events.subscribe", "stream_closed");
    }),
  );

  scenario("fails when the server stops, and later calls cannot connect", (server) =>
    Effect.gen(function* () {
      const { events } = yield* Herdr.eventsSubscribe({
        subscriptions: [{ type: "workspace.created" }],
      });
      const reading = yield* Effect.forkScoped(Effect.flip(Stream.runDrain(events)));

      yield* Herdr.serverStop({});

      expect(yield* Fiber.join(reading)).toMatchObject({
        _tag: "HerdrConnectionClosed",
        method: "events.subscribe",
      });
      yield* server.exited;
      expect(yield* Effect.flip(Herdr.ping({}))).toMatchObject({ _tag: "HerdrConnectFailed" });
    }),
  );
});

describe("an SSH agent registration", () => {
  scenario("is held until its scope closes", (server) =>
    Effect.gen(function* () {
      const agent = yield* sshAgent;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { closed, type } = yield* Herdr.serverSshAgentRegister({ socket_path: agent });
          expect(type).toBe("ok");
          expect(
            yield* Stream.runDrain(closed).pipe(Effect.timeout("300 millis"), Effect.flip),
          ).toMatchObject({ _tag: "TimeoutError" });
          expect(server.sshAgent()).toBe(agent);
        }),
      );
      yield* server.dropsSshAgent(agent);
    }),
  );
});
