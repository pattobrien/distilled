import * as Duplex from "@distilled.cloud/core/duplex";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as Socket from "effect/socket/Socket";
import { describe, expect, test } from "vitest";
import { negotiate } from "../src/negotiate.ts";
import * as V1Agent from "../src/v1/agent.ts";
import * as V1Client from "../src/v1/client.ts";
import * as V2Agent from "../src/v2/agent.ts";
import * as V2Client from "../src/v2/client.ts";
import { run, socketPair } from "./socket-pair.ts";

const info = { name: "test", version: "1.0.0" };
const allow = { optionId: "yes", name: "Yes", kind: "allow_once" } as const;
const allowed = { outcome: { outcome: "selected", optionId: "yes" } } as const;

/** A client of both versions that notes, slowly, what its handlers are given. */
const speakBoth = (socket: Socket.Socket) => {
  const seen: string[] = [];
  const see = (what: string) =>
    Effect.andThen(
      Effect.sleep("20 millis"),
      Effect.sync(() => seen.push(what)),
    );
  const agreed = negotiate({
    socket,
    timeout: "200 millis",
    versions: [
      V1Client.version({
        initialize: { clientInfo: info },
        onSessionUpdate: ({ update }) => see(`v1 ${update.sessionUpdate}`),
        onRequestPermission: ({ toolCall }) => Effect.as(see(`v1 ${toolCall.toolCallId}`), allowed),
      }),
      V2Client.version({
        initialize: { info },
        onSessionUpdate: ({ update }) => see(`v2 ${update.sessionUpdate}`),
        onRequestPermission: ({ title }) => Effect.as(see(`v2 ${title}`), allowed),
      }),
    ],
  });
  return { agreed, seen };
};

/** An agent that answers the first message with `lines`, in one piece, and notes what it reads. */
const scriptedAgent = (socket: Socket.Socket, ...lines: ReadonlyArray<object>) =>
  Effect.gen(function* () {
    const read: unknown[] = [];
    const closed = yield* Deferred.make<void>();
    const transport = yield* Duplex.lineTransport(socket, { onError: (error) => error });
    const next = Effect.map(transport.pull, (frames) => {
      read.push(...frames.map((frame) => JSON.parse(String(frame))));
    });
    yield* next.pipe(
      Effect.andThen(transport.write(lines.map((line) => JSON.stringify(line)).join("\n"))),
      Effect.andThen(Effect.forever(next)),
      Effect.ignore,
      Effect.ensuring(Deferred.succeed(closed, undefined)),
      Effect.forkScoped,
    );
    return { read, closed: Deferred.await(closed) };
  });

const answers = (result: object) => ({ jsonrpc: "2.0", id: 1, result });

/** Compiles only if a version needs no service but those its handlers do. */
export const withoutHandlers = (socket: Socket.Socket): Effect.Effect<unknown, unknown> =>
  Effect.scoped(negotiate({ socket, versions: [V2Client.version({ initialize: { info } })] }));

describe("a client that speaks v1 and v2", () => {
  test("speaks v2 with an agent that answers v2, and `drained` waits for the turn's updates", () =>
    run(
      Effect.gen(function* () {
        const socket = yield* socketPair;
        const { agreed, seen } = speakBoth(socket.client);
        const agent = V2Agent.connect({
          socket: socket.agent,
          onInitialize: ({ protocolVersion }) => Effect.succeed({ protocolVersion, info }),
          onPrompt: ({ sessionId }) =>
            Effect.gen(function* () {
              yield* V2Agent.requestPermission({ sessionId, title: "sure?", options: [allow] });
              const update = { sessionUpdate: "state_update", state: "running" } as const;
              yield* V2Agent.updateSession({ sessionId, update });
              return { messageId: "m-1" };
            }),
        });
        yield* Effect.gen(function* () {
          const { connection, protocolVersion, initialized } = yield* agreed;
          expect({ protocolVersion, initialized }).toMatchObject({
            protocolVersion: 2,
            initialized: { info },
          });
          yield* V2Client.prompt({ sessionId: "s-1", prompt: [] }).pipe(
            Effect.provideService(V2Client.AcpConnection, connection),
          );
          expect(seen).toEqual(["v2 sure?"]);
          yield* connection.drained;
          expect(seen).toEqual(["v2 sure?", "v2 state_update"]);
        }).pipe(Effect.provide(agent));
      }),
    ));

  test("asks for v2, and speaks v1 with an agent that answers v1", () =>
    run(
      Effect.gen(function* () {
        const socket = yield* socketPair;
        const { agreed, seen } = speakBoth(socket.client);
        const asked: number[] = [];
        const agent = V1Agent.connect({
          socket: socket.agent,
          onInitialize: ({ protocolVersion }) =>
            Effect.sync(() => {
              asked.push(protocolVersion);
              return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
            }),
          onPrompt: ({ sessionId }) =>
            Effect.as(
              V1Agent.requestPermission({
                sessionId,
                toolCall: { toolCallId: "t-1" },
                options: [allow],
              }),
              { stopReason: "end_turn" },
            ),
        });
        yield* Effect.gen(function* () {
          const link = yield* agreed;
          expect(asked).toEqual([2]);
          if (link.protocolVersion !== 1) return expect.unreachable("the agent answered v1");
          expect(link.initialized.agentCapabilities?.loadSession).toBe(true);
          const { stopReason } = yield* V1Client.prompt({ sessionId: "s-1", prompt: [] }).pipe(
            Effect.provideService(V1Client.AcpConnection, link.connection),
          );
          expect({ stopReason, seen }).toEqual({ stopReason: "end_turn", seen: ["v1 t-1"] });
        }).pipe(Effect.provide(agent));
      }),
    ));

  test.each([1, 2])("handles what a v%i agent sends straight after `initialize`", (version) =>
    run(
      Effect.gen(function* () {
        const socket = yield* socketPair;
        const { agreed, seen } = speakBoth(socket.client);
        const sessionId = "s-1";
        const agent = yield* scriptedAgent(
          socket.agent,
          answers({ protocolVersion: version, info }),
          {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: { sessionUpdate: "available_commands_update", availableCommands: [] },
            },
          },
          {
            jsonrpc: "2.0",
            id: "ask",
            method: "session/request_permission",
            params: { sessionId, title: "t", toolCall: { toolCallId: "t" }, options: [allow] },
          },
        );
        const { connection } = yield* agreed;
        yield* connection.drained;
        yield* Effect.sleep("50 millis");
        expect(seen.toSorted()).toEqual([`v${version} available_commands_update`, `v${version} t`]);
        expect(agent.read.at(-1)).toMatchObject({ id: "ask", result: allowed });
      }),
    ),
  );

  test.each([
    {
      agent: "answers a version it does not speak",
      line: answers({ protocolVersion: 3 }),
      error: { _tag: "AcpVersionNotSupported", answered: 3, supported: [1, 2] },
    },
    {
      agent: "answers no version",
      line: answers({}),
      error: { _tag: "AcpParseError" },
    },
    {
      agent: "refuses its version",
      line: { jsonrpc: "2.0", id: 1, error: { code: -32022, message: "v3 and later" } },
      error: { _tag: "UnsupportedProtocolVersion" },
    },
    {
      agent: "asks before it answers",
      line: { jsonrpc: "2.0", id: "ask", method: "session/request_permission", params: {} },
      error: { _tag: "AcpRequestFailed", method: "initialize" },
    },
  ])("fails, and closes the connection, when the agent $agent", ({ line, error }) =>
    run(
      Effect.gen(function* () {
        const socket = yield* socketPair;
        const agent = yield* scriptedAgent(socket.agent, line);
        expect(yield* Effect.flip(speakBoth(socket.client).agreed)).toMatchObject(error);
        yield* agent.closed;
      }),
    ),
  );

  test("is told by `closed` that the agent went away, after what it sent last is handled", () =>
    run(
      Effect.gen(function* () {
        const socket = yield* socketPair;
        const { agreed, seen } = speakBoth(socket.client);
        const agent = V2Agent.connect({
          socket: socket.agent,
          onInitialize: ({ protocolVersion }) => Effect.succeed({ protocolVersion, info }),
        });
        const connection = yield* Effect.gen(function* () {
          const { connection } = yield* agreed;
          const update = { sessionUpdate: "state_update", state: "idle" } as const;
          yield* V2Agent.updateSession({ sessionId: "s-1", update });
          return connection;
        }).pipe(Effect.provide(agent));
        expect(yield* connection.closed).toMatchObject({
          message: "the agent closed the connection",
        });
        expect(seen).toEqual(["v2 state_update"]);
      }),
    ));

  test("gives the agreed version's handlers what the agent asked of an extension before", () =>
    run(
      Effect.gen(function* () {
        const socket = yield* socketPair;
        const agent = yield* scriptedAgent(
          socket.agent,
          { jsonrpc: "2.0", id: "x", method: "_acme/ask" },
          answers({ protocolVersion: 1 }),
        );
        yield* negotiate({
          socket: socket.client,
          versions: [
            V1Client.version({
              initialize: {},
              onExtensionMethod: ({ method }) => Effect.succeed(method),
            }),
          ],
        });
        yield* Effect.sleep(20);
        expect(agent.read[1]).toEqual({ jsonrpc: "2.0", id: "x", result: "_acme/ask" });
      }),
    ));
});
