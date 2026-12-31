import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import { describe, expect, test } from "vitest";
import * as V2UnstableAgent from "../src/unstable/v2/agent.ts";
import * as V2UnstableClient from "../src/unstable/v2/client.ts";
import * as V1Agent from "../src/v1/agent.ts";
import * as V1Client from "../src/v1/client.ts";
import * as V2Agent from "../src/v2/agent.ts";
import * as V2Client from "../src/v2/client.ts";

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
  Effect.runPromise(effect.pipe(Effect.scoped, Effect.timeout("4 seconds")));

/** The two ends of one connection, in memory. */
const socketPair = Effect.gen(function* () {
  const toAgent = new TransformStream<Uint8Array, Uint8Array>();
  const toClient = new TransformStream<Uint8Array, Uint8Array>();
  const end = (readable: ReadableStream<Uint8Array>, writable: WritableStream<Uint8Array>) =>
    Socket.fromTransformStream(Effect.succeed({ readable, writable }));
  return {
    client: yield* end(toClient.readable, toAgent.writable),
    agent: yield* end(toAgent.readable, toClient.writable),
  };
});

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
