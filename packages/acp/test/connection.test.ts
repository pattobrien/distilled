import * as Duplex from "@distilled.cloud/core/duplex";
import * as MaxMessageBytes from "@distilled.cloud/core/max-message-bytes";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import type * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import { describe, expect, test } from "vitest";
import * as V1UnstableAgent from "../src/unstable/v1/agent.ts";
import * as V1UnstableClient from "../src/unstable/v1/client.ts";
import * as V2UnstableAgent from "../src/unstable/v2/agent.ts";
import * as V2UnstableClient from "../src/unstable/v2/client.ts";
import * as V1Agent from "../src/v1/agent.ts";
import * as V1Client from "../src/v1/client.ts";
import * as V2Agent from "../src/v2/agent.ts";
import * as V2Client from "../src/v2/client.ts";
import { run, socketPair } from "./socket-pair.ts";

const secretOf = (value: string | Redacted.Redacted<string>) =>
  Redacted.isRedacted(value) ? Redacted.value(value) : `not redacted: ${value}`;

const env = [{ name: "API_KEY", value: Redacted.make("secret123") }];
const allow = { optionId: "yes", name: "Yes", kind: "allow_once" } as const;

describe("a client and an agent built from the SDK", () => {
  test("v1: a prompt with updates and a permission ask", () =>
    run(
      Effect.gen(function* () {
        const socket = yield* socketPair;
        const secrets: string[] = [];
        const agent = V1Agent.connect({
          socket: socket.agent,
          onInitialize: ({ protocolVersion }) => Effect.succeed({ protocolVersion }),
          onNewSession: ({ mcpServers }) =>
            Effect.sync(() => {
              for (const server of mcpServers) {
                if ("env" in server) secrets.push(...server.env.map((e) => secretOf(e.value)));
              }
              return { sessionId: "s-1" };
            }),
          onPrompt: ({ sessionId }) =>
            Effect.gen(function* () {
              yield* V1Agent.updateSession({
                sessionId,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "thinking" },
                },
              });
              const { outcome } = yield* V1Agent.requestPermission({
                sessionId,
                toolCall: { toolCallId: "t-1" },
                options: [allow],
              });
              return { stopReason: outcome.outcome === "selected" ? "end_turn" : "cancelled" };
            }),
        });
        const client = V1Client.connect({
          socket: socket.client,
          onRequestPermission: ({ options }) =>
            Effect.succeed({ outcome: { outcome: "selected", optionId: options[0]!.optionId } }),
        });
        yield* Effect.gen(function* () {
          expect(yield* V1Client.initialize({ protocolVersion: 1 })).toMatchObject({
            protocolVersion: 1,
          });
          const { sessionId } = yield* V1Client.newSession({
            cwd: "/repo",
            mcpServers: [{ name: "files", command: "mcp-files", args: [], env }],
          });
          const { stopReason } = yield* V1Client.prompt({
            sessionId,
            prompt: [{ type: "text", text: "hi" }],
          });
          const said = yield* V1Client.sessionUpdates().pipe(
            Stream.take(1),
            Stream.map(({ update }) =>
              update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
                ? update.content.text
                : update.sessionUpdate,
            ),
            Stream.runCollect,
          );
          yield* V1Client.cancelSession({ sessionId });
          const cancels = yield* V1Agent.sessionCancels().pipe(Stream.take(1), Stream.runCollect);
          expect({ said, stopReason, secrets, cancels }).toEqual({
            said: ["thinking"],
            stopReason: "end_turn",
            secrets: ["secret123"],
            cancels: [{ sessionId }],
          });
        }).pipe(Effect.provide(Layer.mergeAll(agent, client)));
      }),
    ));

  test("v2: a prompt with updates and a permission ask", () =>
    run(
      Effect.gen(function* () {
        const socket = yield* socketPair;
        const secrets: string[] = [];
        const info = { name: "test", version: "1.0.0" };
        const agent = V2Agent.connect({
          socket: socket.agent,
          onInitialize: ({ protocolVersion }) => Effect.succeed({ protocolVersion, info }),
          onNewSession: ({ mcpServers }) =>
            Effect.sync(() => {
              for (const server of mcpServers ?? []) {
                if (server.type === "stdio") {
                  secrets.push(...(server.env ?? []).map((e) => secretOf(e.value)));
                }
              }
              return { sessionId: "s-1" };
            }),
          onPrompt: ({ sessionId }) =>
            Effect.gen(function* () {
              yield* V2Agent.updateSession({
                sessionId,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  messageId: "m-1",
                  content: { type: "text", text: "thinking" },
                },
              });
              yield* V2Agent.updateSession({
                sessionId,
                update: { sessionUpdate: "_acme/diagram", source: "A-->B" },
              });
              const { outcome } = yield* V2Agent.requestPermission({
                sessionId,
                title: "Run the tests?",
                options: [allow],
              });
              return { messageId: outcome.outcome === "selected" ? "allowed" : "denied" };
            }),
        });
        const client = V2Client.connect({
          socket: socket.client,
          onRequestPermission: ({ options }) =>
            Effect.succeed({ outcome: { outcome: "selected", optionId: options[0]!.optionId } }),
        });
        yield* Effect.gen(function* () {
          expect(yield* V2Client.initialize({ protocolVersion: 2, info })).toMatchObject({
            protocolVersion: 2,
            info,
          });
          const { sessionId } = yield* V2Client.newSession({
            cwd: "/repo",
            mcpServers: [{ type: "stdio", name: "files", command: "mcp-files", args: [], env }],
          });
          const { messageId } = yield* V2Client.prompt({
            sessionId,
            prompt: [{ type: "text", text: "hi" }],
          });
          const said = yield* V2Client.sessionUpdates().pipe(
            Stream.take(2),
            Stream.map(({ update }) =>
              update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
                ? update.content.text
                : update.sessionUpdate,
            ),
            Stream.runCollect,
          );
          yield* V2Client.cancelSession({ sessionId });
          const cancels = yield* V2Agent.sessionCancels().pipe(Stream.take(1), Stream.runCollect);
          expect({ said, messageId, secrets, cancels }).toEqual({
            said: ["thinking", "_acme/diagram"],
            messageId: "allowed",
            secrets: ["secret123"],
            cancels: [{ sessionId }],
          });
        }).pipe(Effect.provide(Layer.mergeAll(agent, client)));
      }),
    ));
});

describe("an error the agent answers with", () => {
  test("is the class of its wire code, however the handler failed", () =>
    run(
      Effect.gen(function* () {
        const socket = yield* socketPair;
        const agent = V1Agent.connect({
          socket: socket.agent,
          onNewSession: () =>
            Effect.fail(
              new V1Agent.AuthenticationRequired({ code: -32000, message: "sign in first" }),
            ),
          onLoadSession: ({ sessionId }) =>
            Effect.fail(new Duplex.AskRefused({ code: -32002, message: `no ${sessionId}` })),
          onLogout: () => Effect.fail(new Duplex.AskRefused({ code: -32050, message: "busy" })),
          onPrompt: ({ sessionId }) =>
            Effect.as(V1Agent.readTextFile({ sessionId, path: "/a" }), { stopReason: "end_turn" }),
        });
        const client = V1Client.connect({ socket: socket.client });
        const session = { cwd: "/repo", mcpServers: [] };
        yield* Effect.gen(function* () {
          expect(yield* Effect.flip(V1Client.newSession(session))).toMatchObject({
            _tag: "AuthenticationRequired",
            code: -32000,
            message: "sign in first",
          });
          expect(
            yield* Effect.flip(V1Client.loadSession({ ...session, sessionId: "s-9" })),
          ).toMatchObject({ _tag: "ResourceNotFound", code: -32002, message: "no s-9" });
          expect(yield* Effect.flip(V1Client.logout())).toMatchObject({
            _tag: "AcpRequestFailed",
            method: "logout",
            code: -32050,
          });
          expect(yield* Effect.flip(V1Client.listSessions())).toBeInstanceOf(
            V1Client.MethodNotFound,
          );
          expect(
            yield* Effect.flip(V1Client.prompt({ sessionId: "s-1", prompt: [] })),
          ).toBeInstanceOf(V1Client.MethodNotFound);
        }).pipe(Effect.provide(Layer.mergeAll(agent, client)));
      }),
    ));

  test("v2 and the unstable schemas have codes of their own", () =>
    run(
      Effect.gen(function* () {
        const v2 = yield* socketPair;
        const v2Agent = V2Agent.connect({
          socket: v2.agent,
          onInitialize: () =>
            Effect.fail(
              new V2Agent.UnsupportedProtocolVersion({ code: -32022, message: "v3 and later" }),
            ),
        });
        expect(
          yield* V2Client.initialize({
            protocolVersion: 2,
            info: { name: "test", version: "1.0.0" },
          }).pipe(
            Effect.flip,
            Effect.provide(Layer.mergeAll(v2Agent, V2Client.connect({ socket: v2.client }))),
          ),
        ).toBeInstanceOf(V2Client.UnsupportedProtocolVersion);

        const overloaded = new V1UnstableAgent.Overloaded({ code: -32004, message: "later" });
        const unstable = yield* socketPair;
        const unstableAgent = V1UnstableAgent.connect({
          socket: unstable.agent,
          onForkSession: () => Effect.fail(overloaded),
        });
        const forked = V1UnstableClient.forkSession({ sessionId: "s-1", cwd: "/repo" }).pipe(
          Effect.catchTag("Overloaded", (error) => Effect.succeed(error.message)),
        );
        expect(
          yield* Effect.provide(
            forked,
            Layer.mergeAll(unstableAgent, V1UnstableClient.connect({ socket: unstable.client })),
          ),
        ).toBe("later");
      }),
    ));
});

test("unstable v2: MCP messages go both ways", () =>
  run(
    Effect.gen(function* () {
      const socket = yield* socketPair;
      const inner = { serverId: "files", requestId: "r-1" };
      const agent = V2UnstableAgent.connect({ socket: socket.agent });
      const client = V2UnstableClient.connect({
        socket: socket.client,
        onMessageMcp: ({ method }) => Effect.succeed({ result: { answered: method } }),
      });
      yield* Effect.gen(function* () {
        const reply = yield* Effect.forkChild(
          V2UnstableAgent.messageMcp({ ...inner, method: "tools/list" }),
        );
        yield* V2UnstableClient.notifyMcpMessage({ ...inner, method: "ping" });
        const told = yield* V2UnstableAgent.mcpMessages().pipe(Stream.take(1), Stream.runCollect);
        expect(yield* Fiber.join(reply)).toMatchObject({ result: { answered: "tools/list" } });
        expect(told).toMatchObject([{ method: "ping" }]);
      }).pipe(Effect.provide(Layer.mergeAll(agent, client)));
    }),
  ));

describe("an event with a handler", () => {
  const prompted = V1Client.prompt({ sessionId: "s-1", prompt: [] });
  const chattyAgent = (socket: Socket.Socket) =>
    V1Agent.connect({
      socket,
      onPrompt: ({ sessionId }) =>
        Effect.forEach(["one", "two"], (text) =>
          V1Agent.updateSession({
            sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
          }),
        ).pipe(Effect.as({ stopReason: "end_turn" as const })),
    });

  test("`prompt`, then `drained`, waits for a slow handler of its updates", () =>
    run(
      Effect.gen(function* () {
        const socket = yield* socketPair;
        const handled: string[] = [];
        const client = V1Client.connect({
          socket: socket.client,
          onSessionUpdate: ({ update }) =>
            Effect.gen(function* () {
              yield* Effect.sleep("50 millis");
              if (update.sessionUpdate !== "agent_message_chunk") return;
              if (update.content.type === "text") handled.push(update.content.text);
            }),
        });
        yield* Effect.gen(function* () {
          yield* prompted;
          expect(handled).toEqual([]);
          yield* V1Client.drained;
          expect(handled).toEqual(["one", "two"]);
        }).pipe(Effect.provide(Layer.mergeAll(chattyAgent(socket.agent), client)));
      }),
    ));

  test("`drained` in it does not wait for the handler itself", () =>
    run(
      Effect.gen(function* () {
        const socket = yield* socketPair;
        let handled = 0;
        const client = V1Client.connect({
          socket: socket.client,
          onSessionUpdate: () =>
            Effect.andThen(
              V1Client.drained,
              Effect.sync(() => (handled += 1)),
            ),
        });
        yield* Effect.andThen(prompted, V1Client.drained).pipe(
          Effect.provide(Layer.mergeAll(chattyAgent(socket.agent), client)),
        );
        expect(handled).toBe(2);
      }),
    ));
});

test("an interrupted call interrupts the handler that answers it", () =>
  run(
    Effect.gen(function* () {
      const socket = yield* socketPair;
      const started = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      const agent = V2Agent.connect({
        socket: socket.agent,
        onPrompt: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
          ),
      });
      yield* Effect.gen(function* () {
        const call = yield* Effect.forkChild(V2Client.prompt({ sessionId: "s-1", prompt: [] }));
        yield* Deferred.await(started);
        yield* Fiber.interrupt(call);
        yield* Deferred.await(interrupted);
      }).pipe(Effect.provide(Layer.mergeAll(agent, V2Client.connect({ socket: socket.client }))));
    }),
  ));

test("a message over `maxMessageBytes`, or the layer's limit, ends the connection", () =>
  run(
    Effect.gen(function* () {
      const failureOf = Effect.fnUntraced(function* (
        maxMessageBytes: number | undefined,
        limit: Layer.Layer<MaxMessageBytes.MaxMessageBytes>,
      ) {
        const socket = yield* socketPair;
        const agent = V1Agent.connect({
          socket: socket.agent,
          onNewSession: () => Effect.succeed({ sessionId: "s".repeat(200) }),
        });
        const client = V1Client.connect({ socket: socket.client, maxMessageBytes });
        return yield* V1Client.newSession({ cwd: "/repo", mcpServers: [] }).pipe(
          Effect.provide(Layer.mergeAll(agent, Layer.provide(client, limit))),
          Effect.flip,
        );
      });
      const failure = {
        _tag: "AcpConnectionError",
        message: "the connection to the agent closed: 1009: a message is larger than 200 bytes",
      };
      expect(yield* failureOf(200, MaxMessageBytes.of(1000))).toMatchObject(failure);
      expect(yield* failureOf(undefined, MaxMessageBytes.of(200))).toMatchObject(failure);
      expect(yield* failureOf(-1, MaxMessageBytes.of(200))).toMatchObject({
        message: "maxMessageBytes must be a positive whole number, got -1",
      });
    }),
  ));

describe("`closed` tells a side that only has handlers", () => {
  const entries = [
    { entry: "v1", Client: V1Client, Agent: V1Agent },
    { entry: "v2", Client: V2Client, Agent: V2Agent },
    { entry: "unstable v1", Client: V1UnstableClient, Agent: V1UnstableAgent },
    { entry: "unstable v2", Client: V2UnstableClient, Agent: V2UnstableAgent },
  ];

  test.each(entries)("$entry: that the other side went away", ({ Client, Agent }) =>
    run(
      Effect.gen(function* () {
        const toClient = yield* socketPair;
        yield* Effect.gen(function* () {
          const waiting = yield* Effect.forkChild(Client.closed);
          yield* Effect.scoped(Layer.build(Agent.connect({ socket: toClient.agent })));
          expect(yield* Fiber.join(waiting)).toMatchObject({
            _tag: "AcpConnectionError",
            message: "the agent closed the connection",
          });
        }).pipe(Effect.provide(Client.connect({ socket: toClient.client })));

        const toAgent = yield* socketPair;
        yield* Effect.gen(function* () {
          const waiting = yield* Effect.forkChild(Agent.closed);
          yield* Effect.scoped(Layer.build(Client.connect({ socket: toAgent.client })));
          expect(yield* Fiber.join(waiting)).toMatchObject({
            message: "the client closed the connection",
          });
          yield* Agent.drained;
        }).pipe(Effect.provide(Agent.connect({ socket: toAgent.agent })));
      }),
    ),
  );

  test("that it closed the connection itself", () =>
    run(
      Effect.gen(function* () {
        const socket = yield* socketPair;
        const waiting = yield* Effect.gen(function* () {
          const connection = yield* V1Client.AcpConnection;
          return yield* Effect.forkDetach(connection.closed);
        }).pipe(Effect.provide(V1Client.connect({ socket: socket.client })));
        expect(yield* Fiber.join(waiting)).toMatchObject({
          message: "the connection to the agent was closed",
        });
      }),
    ));

  test("that it ended the connection over a message that is too large, or too many", () =>
    run(
      Effect.gen(function* () {
        const reasonOf = Effect.fnUntraced(function* (
          options: { readonly maxMessageBytes?: number; readonly eventBuffer?: number },
          texts: ReadonlyArray<string>,
        ) {
          const socket = yield* socketPair;
          const agent = V1Agent.connect({ socket: socket.agent });
          const client = V1Client.connect({
            socket: socket.client,
            ...options,
            onSessionUpdate: () => Effect.sleep("20 millis"),
          });
          return yield* Effect.gen(function* () {
            yield* Effect.forEach(texts, (text) =>
              V1Agent.updateSession({
                sessionId: "s-1",
                update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
              }),
            ).pipe(Effect.ignore, Effect.forkChild);
            return yield* V1Client.closed;
          }).pipe(Effect.provide(Layer.mergeAll(agent, client)));
        });
        expect(yield* reasonOf({ maxMessageBytes: 200 }, ["a".repeat(200)])).toMatchObject({
          message: "the connection to the agent closed: 1009: a message is larger than 200 bytes",
        });
        expect(yield* reasonOf({ eventBuffer: 1 }, ["1", "2", "3", "4"])).toMatchObject({
          message: "session/update messages were not read fast enough",
        });
      }),
    ));
});

test("extension methods go both ways, through the raw connection and its handlers", () =>
  run(
    Effect.gen(function* () {
      const socket = yield* socketPair;
      const notes: unknown[] = [];
      const agent = V1Agent.connect({
        socket: socket.agent,
        onExtensionMethod: ({ method, params }) =>
          method === "_acme/fail"
            ? Effect.fail(new V1Agent.AuthenticationRequired({ code: -32000, message: "log in" }))
            : Effect.gen(function* () {
                const client = yield* V1Agent.AcpAgentConnection;
                yield* client.notify("_acme/progress", { done: 1 });
                return { method, params, client: yield* client.request("_acme/window", null) };
              }),
      });
      const client = V1Client.connect({
        socket: socket.client,
        onExtensionMethod: ({ method }) => Effect.succeed(`${method} open`),
        onExtensionNotification: (note) => Effect.sync(() => notes.push(note)),
      });
      yield* Effect.gen(function* () {
        const connection = yield* V1Client.AcpConnection;
        expect(yield* connection.request("_acme/index", { path: "/repo" })).toEqual({
          _tag: "Success",
          value: {
            method: "_acme/index",
            params: { path: "/repo" },
            client: { _tag: "Success", value: "_acme/window open" },
          },
        });
        yield* V1Client.drained;
        expect(notes).toEqual([{ method: "_acme/progress", params: { done: 1 } }]);
        expect(yield* connection.request("_acme/fail", null)).toMatchObject({
          _tag: "Failure",
          error: { code: -32000, message: "log in" },
        });
      }).pipe(Effect.provide(Layer.mergeAll(agent, client)));
    }),
  ));

test("a call has a client span and its handler a server span, without the payload", async () => {
  const spans: Tracer.NativeSpan[] = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      return span;
    },
  });
  await run(
    Effect.gen(function* () {
      const socket = yield* socketPair;
      const agent = V2Agent.connect({
        socket: socket.agent,
        onNewSession: () => Effect.succeed({ sessionId: "s-1" }),
        onPrompt: ({ sessionId }) =>
          Effect.as(
            V2Agent.updateSession({
              sessionId,
              update: { sessionUpdate: "state_update", state: "running" },
            }),
            { messageId: "m-1" },
          ),
      });
      yield* Effect.gen(function* () {
        const { sessionId } = yield* V2Client.newSession({
          cwd: "/repo",
          mcpServers: [{ type: "stdio", name: "files", command: "mcp-files", args: [], env }],
        });
        yield* V2Client.prompt({ sessionId, prompt: [{ type: "text", text: "my prompt" }] });
      }).pipe(Effect.provide(Layer.mergeAll(agent, V2Client.connect({ socket: socket.client }))));
    }).pipe(Effect.withTracer(tracer)),
  );
  expect(
    spans.map(({ name, kind, attributes }) => [name, kind, Object.fromEntries(attributes)]),
  ).toEqual(
    [
      ["Acp.NewSession", "client", "session/new"],
      ["Acp.NewSession", "server", "session/new"],
      ["Acp.Prompt", "client", "session/prompt"],
      ["Acp.Prompt", "server", "session/prompt"],
      ["Acp.UpdateSession", "client", "session/update"],
    ].map(([name, kind, method]) => [
      name,
      kind,
      { "rpc.system.name": "jsonrpc", "rpc.method": method },
    ]),
  );
});
