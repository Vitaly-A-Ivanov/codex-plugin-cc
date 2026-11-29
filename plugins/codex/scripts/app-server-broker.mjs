#!/usr/bin/env node

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import process from "node:process";

import { parseArgs } from "./lib/args.mjs";
import { BROKER_BUSY_RPC_CODE, CodexAppServerClient } from "./lib/app-server.mjs";
import { createBrokerSubscriptions } from "./lib/broker-subscriptions.mjs";
import { parseBrokerEndpoint } from "./lib/broker-endpoint.mjs";
import { clearBrokerSession, getBrokerIdleMs, loadBrokerSession, teardownBrokerSession } from "./lib/broker-lifecycle.mjs";

const STREAMING_METHODS = new Set(["turn/start", "review/start", "thread/compact/start"]);

function buildStreamThreadIds(method, params, result) {
  const threadIds = new Set();
  if (params?.threadId) {
    threadIds.add(params.threadId);
  }
  if (method === "review/start" && result?.reviewThreadId) {
    threadIds.add(result.reviewThreadId);
  }
  return threadIds;
}

function completesStream(params, stream) {
  const turnId = params?.turn?.id ?? params?.turnId;
  return (!params?.threadId || stream.threadIds.has(params.threadId)) &&
    (!turnId || !stream.turnId || turnId === stream.turnId);
}

function buildJsonRpcError(code, message, data) {
  return data === undefined ? { code, message } : { code, message, data };
}

function send(socket, message) {
  if (socket.destroyed) {
    return;
  }
  socket.write(`${JSON.stringify(message)}\n`);
}

function isInterruptRequest(message) {
  return message?.method === "turn/interrupt";
}

function writePidFile(pidFile) {
  if (!pidFile) {
    return;
  }
  fs.mkdirSync(path.dirname(pidFile), { recursive: true });
  fs.writeFileSync(pidFile, `${process.pid}\n`, "utf8");
}

async function main() {
  const [subcommand, ...argv] = process.argv.slice(2);
  if (subcommand !== "serve") {
    throw new Error("Usage: node scripts/app-server-broker.mjs serve --endpoint <value> [--cwd <path>] [--pid-file <path>]");
  }

  const { options } = parseArgs(argv, {
    valueOptions: ["cwd", "pid-file", "endpoint"]
  });

  if (!options.endpoint) {
    throw new Error("Missing required --endpoint.");
  }

  const cwd = options.cwd ? path.resolve(process.cwd(), options.cwd) : process.cwd();
  const endpoint = String(options.endpoint);
  const listenTarget = parseBrokerEndpoint(endpoint);
  const pidFile = options["pid-file"] ? path.resolve(options["pid-file"]) : null;
  writePidFile(pidFile);

  const appClient = await CodexAppServerClient.connect(cwd, { disableBroker: true });
  let activeRequestSocket = null;
  let activeStream = null;
  let startingStreamCompletions = null;
  let pendingRequests = 0;
  let idleTimer = null;
  let shuttingDown = false;
  const idleMs = getBrokerIdleMs();
  const sockets = new Set();
  const requestSockets = new Set();
  const subscriptions = createBrokerSubscriptions(appClient, updateIdleTimer);

  function updateIdleTimer() {
    clearTimeout(idleTimer);
    idleTimer = null;
    if (!shuttingDown && sockets.size === 0 && pendingRequests === 0 && !activeStream && !subscriptions.busy) {
      idleTimer = setTimeout(shutdown, idleMs);
    }
  }

  function removeSocket(socket) {
    if (!sockets.delete(socket)) return;
    if (activeRequestSocket === socket) {
      activeRequestSocket = null;
    }
    releaseDisconnectedSocket(socket);
    updateIdleTimer();
  }

  function releaseDisconnectedSocket(socket) {
    if (!shuttingDown && !sockets.has(socket) && !requestSockets.has(socket) && activeStream?.socket !== socket) {
      subscriptions.release(socket);
    }
  }

  function routeNotification(message) {
    subscriptions.observe(message);
    const target = activeRequestSocket ?? activeStream?.socket;
    if (target) send(target, message);
    const terminalError = message.method === "error" && message.params?.willRetry === false &&
      message.params.threadId && message.params.turnId;
    if (message.method !== "turn/completed" && !terminalError) return;

    // The response and completion can arrive in the same read from Codex.
    startingStreamCompletions?.push(message.params);
    if (activeStream && completesStream(message.params, activeStream)) {
      const { socket } = activeStream;
      activeStream = null;
      releaseDisconnectedSocket(socket);
      updateIdleTimer();
    }
  }

  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    clearTimeout(idleTimer);
    const closed = new Promise((resolve) => server.close(resolve));
    for (const socket of sockets) {
      socket.destroySoon();
    }
    await appClient.close().catch(() => {});
    await closed;
    if (listenTarget.kind === "unix") fs.rmSync(listenTarget.path, { force: true });
    if (pidFile) fs.rmSync(pidFile, { force: true });

    const session = loadBrokerSession(cwd);
    if (session?.endpoint === endpoint && session.pid === process.pid) {
      clearBrokerSession(cwd);
      teardownBrokerSession(session);
    }
    process.exit(0);
  }

  appClient.setNotificationHandler(routeNotification);

  const server = net.createServer((socket) => {
    if (shuttingDown) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    updateIdleTimer();
    socket.setEncoding("utf8");
    let buffer = "";
    let lastRequest = null;

    socket.on("data", (chunk) => {
      buffer += chunk;
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        newlineIndex = buffer.indexOf("\n");

        if (!line.trim()) {
          continue;
        }

        let message;
        try {
          message = JSON.parse(line);
        } catch (error) {
          send(socket, {
            id: null,
            error: buildJsonRpcError(-32700, `Invalid JSON: ${error.message}`)
          });
          continue;
        }

        if (message.id !== undefined && message.method === "initialize") {
          send(socket, {
            id: message.id,
            result: {
              userAgent: "codex-companion-broker"
            }
          });
          continue;
        }

        if (message.method === "initialized" && message.id === undefined) {
          continue;
        }

        if (message.id !== undefined && message.method === "broker/shutdown") {
          if (sockets.size > 1 || pendingRequests > 0 || activeStream || subscriptions.busy) {
            send(socket, {
              id: message.id,
              error: buildJsonRpcError(BROKER_BUSY_RPC_CODE, "Shared Codex broker is busy.")
            });
            continue;
          }
          send(socket, { id: message.id, result: {} });
          void shutdown();
          return;
        }

        if (message.id === undefined) {
          if (message.method === "broker/turn-finished" && activeStream?.socket === socket &&
              message.params?.threadId && message.params?.turn?.id && completesStream(message.params, activeStream)) {
            activeStream = null;
          }
          continue;
        }

        // Serialize requests from each socket, while handling broker control
        // messages immediately even if the socket has a request in progress.
        const request = lastRequest
          ? lastRequest.then(() => forwardRequest(socket, message))
          : forwardRequest(socket, message);
        lastRequest = request;
        void request.finally(() => { if (lastRequest === request) lastRequest = null; });
      }
    });

    socket.on("close", () => removeSocket(socket));
    socket.on("error", () => socket.destroy());
  });

  async function forwardRequest(socket, message) {
    if (shuttingDown || !sockets.has(socket)) return;
    const isStreaming = STREAMING_METHODS.has(message.method);
    const allowInterruptDuringActiveStream =
      isInterruptRequest(message) && activeStream && activeStream.socket !== socket && pendingRequests === 0;

    if (
      ((pendingRequests > 0 && activeRequestSocket !== socket) ||
        (isStreaming && startingStreamCompletions) ||
        (activeStream && (activeStream.socket !== socket || isStreaming))) &&
      !allowInterruptDuringActiveStream
    ) {
      send(socket, {
        id: message.id,
        error: buildJsonRpcError(BROKER_BUSY_RPC_CODE, "Shared Codex broker is busy.")
      });
      return;
    }

    if (isStreaming) startingStreamCompletions = [];
    if (!allowInterruptDuringActiveStream) activeRequestSocket = socket;
    pendingRequests += 1;
    requestSockets.add(socket);

    try {
      const result = await subscriptions.request(socket, message.method, message.params ?? {});
      send(socket, { id: message.id, result });
      const turnStatus = result.turn?.status;
      if (isStreaming && (!turnStatus || turnStatus === "inProgress")) {
        const stream = {
          socket,
          threadIds: buildStreamThreadIds(message.method, message.params ?? {}, result),
          turnId: result.turn?.id
        };
        if (!startingStreamCompletions.some((params) => completesStream(params, stream))) activeStream = stream;
      }
    } catch (error) {
      send(socket, {
        id: message.id,
        error: buildJsonRpcError(error.rpcCode ?? -32000, error.message)
      });
    } finally {
      pendingRequests -= 1;
      requestSockets.delete(socket);
      if (pendingRequests === 0) activeRequestSocket = null;
      if (isStreaming) startingStreamCompletions = null;
      releaseDisconnectedSocket(socket);
      updateIdleTimer();
    }
  }

  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  server.listen(listenTarget.path, updateIdleTimer);
  await appClient.exitPromise;
  await shutdown();
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
