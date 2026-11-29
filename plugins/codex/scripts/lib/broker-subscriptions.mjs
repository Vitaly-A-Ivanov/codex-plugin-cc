import { BROKER_BUSY_RPC_CODE } from "./app-server.mjs";

const THREAD_RESULT_METHODS = new Set(["thread/start", "thread/resume", "thread/fork"]);
const CLEANUP_WAIT_MS = 5000;

export function createBrokerSubscriptions(appClient, onCleanupSettled) {
  const owners = new Map();
  const children = new Map();
  const cleanups = new Map();
  let activeCleanups = 0;
  // Notifications can arrive in the same read as a response, before its thread
  // has been claimed. Keep those relationships for the current request.
  let discoveredChildren = null;

  function claim(socket, threadId) {
    if (!threadId || cleanups.has(threadId)) return;
    if (!owners.has(threadId)) owners.set(threadId, new Set());
    const sockets = owners.get(threadId);
    if (sockets.has(socket)) return;
    sockets.add(socket);
    for (const child of children.get(threadId) ?? []) claim(socket, child);
    for (const child of discoveredChildren?.get(threadId) ?? []) inherit(threadId, child);
  }

  function inherit(parent, child) {
    // A delayed notification cannot re-subscribe a child already being released.
    if (!parent || !child || parent === child || cleanups.has(child)) return;
    const sockets = owners.get(parent);
    const relationships = sockets ? children : discoveredChildren;
    if (!relationships) return;
    if (!relationships.has(parent)) relationships.set(parent, new Set());
    relationships.get(parent).add(child);
    for (const socket of sockets ?? []) claim(socket, child);
  }

  function observe(message) {
    if (message.method === "thread/started") {
      const thread = message.params?.thread;
      inherit(thread?.parentThreadId, thread?.id);
    }
    const item = message.params?.item;
    if (item?.type === "collabAgentToolCall") {
      for (const receiver of item.receiverThreadIds ?? []) inherit(item.senderThreadId, receiver);
    }
  }

  function removeOwner(socket, threadId) {
    const sockets = owners.get(threadId);
    if (!sockets?.delete(socket)) return false;
    if (!sockets.size) {
      owners.delete(threadId);
      for (const [parent, descendants] of children) {
        descendants.delete(threadId);
        if (!descendants.size) children.delete(parent);
      }
    }
    return true;
  }

  function unsubscribe(threadId) {
    activeCleanups += 1;
    const operation = (async () => {
      try {
        const result = await appClient.request("thread/unsubscribe", { threadId });
        cleanups.delete(threadId);
        return result;
      } catch (error) {
        // An RPC error is a reply. A transport error or timeout leaves the
        // outcome unknown, so keep blocking claims on this connection.
        if (error.rpcCode !== undefined) cleanups.delete(threadId);
        throw error;
      }
    })().finally(() => {
      activeCleanups -= 1;
      onCleanupSettled();
    });
    cleanups.set(threadId, operation);
    return operation;
  }

  function release(socket, keep = new Set()) {
    for (const threadId of owners.keys()) {
      if (!keep.has(threadId) && removeOwner(socket, threadId) && !owners.has(threadId)) {
        void unsubscribe(threadId).catch((error) => {
          process.stderr.write(`Failed to unsubscribe Codex thread ${threadId}: ${error.message}\n`);
        });
      }
    }
  }

  async function waitForCleanup(threadId) {
    const operation = cleanups.get(threadId);
    if (!operation) return;
    let timer;
    try {
      await Promise.race([
        operation.catch(() => {}),
        new Promise((resolve) => { timer = setTimeout(resolve, CLEANUP_WAIT_MS); })
      ]);
    } finally {
      clearTimeout(timer);
    }
    if (cleanups.has(threadId)) {
      throw Object.assign(new Error("Shared Codex broker is waiting for a thread unsubscribe."), {
        rpcCode: BROKER_BUSY_RPC_CODE
      });
    }
  }

  async function request(socket, method, params) {
    const { threadId } = params;
    const subscribes = THREAD_RESULT_METHODS.has(method);
    const review = method === "review/start";
    if (subscribes || review || method === "thread/unsubscribe") {
      await waitForCleanup(threadId);
    }
    if (method === "thread/unsubscribe") {
      const wasOwner = removeOwner(socket, threadId);
      if (owners.has(threadId)) return { status: wasOwner ? "unsubscribed" : "notSubscribed" };
      try {
        return await unsubscribe(threadId);
      } catch (error) {
        if (wasOwner) claim(socket, threadId);
        throw error;
      }
    }
    if (!subscribes && !review) return appClient.request(method, params);

    const existing = new Set([...owners].filter(([, sockets]) => sockets.has(socket)).map(([id]) => id));
    discoveredChildren = new Map();
    if (method === "thread/resume" || review) claim(socket, threadId);
    try {
      const result = await appClient.request(method, params);
      if (subscribes) claim(socket, result.thread?.id);
      if (review) inherit(threadId, result.reviewThreadId);
      return result;
    } catch (error) {
      release(socket, existing);
      throw error;
    } finally {
      discoveredChildren = null;
    }
  }

  return { get busy() { return activeCleanups > 0; }, observe, release, request };
}
