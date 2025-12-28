import { LoroDoc } from "loro-crdt";

import { base64ToBytes, bytesToBase64 } from "./base64";

export type CollabWsMessage =
  | { type: "snapshot"; data: string }
  | { type: "update"; data: string };

export function parseCollabWsMessage(raw: string): CollabWsMessage | null {
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object") {
    return null;
  }
  const { type, data } = obj as { type?: unknown; data?: unknown };
  if (type === "snapshot" && typeof data === "string") {
    return { type, data };
  }
  if (type === "update" && typeof data === "string") {
    return { type, data };
  }
  return null;
}

export type CollabWsClient = {
  ready: Promise<void>;
  dispose: () => void;
  sendUpdate: (bytes: Uint8Array) => void;
};

export function attachCollabWs(
  ws: WebSocket,
  doc: LoroDoc,
  options: { timeoutMs?: number; onReady?: () => void } = {},
): CollabWsClient {
  let resolveReady: (() => void) | null = null;
  let rejectReady: ((err: Error) => void) | null = null;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  let timer: ReturnType<typeof setTimeout> | null = null;
  if (options.timeoutMs != null) {
    timer = setTimeout(() => {
      rejectReady?.(new Error("ws: timeout waiting for snapshot"));
    }, options.timeoutMs);
  }

  const clearTimer = () => {
    if (timer == null) {
      return;
    }
    clearTimeout(timer);
    timer = null;
  };

  let isReady = false;
  const onMessage = (ev: MessageEvent) => {
    if (typeof ev.data !== "string") {
      return;
    }
    const msg = parseCollabWsMessage(ev.data);
    if (!msg) {
      return;
    }
    if (msg.type === "snapshot") {
      doc.import(base64ToBytes(msg.data));
      if (!isReady) {
        isReady = true;
        clearTimer();
        options.onReady?.();
        resolveReady?.();
      }
      return;
    }
    if (msg.type === "update") {
      doc.import(base64ToBytes(msg.data));
    }
  };

  const onError = () => {
    if (!isReady) {
      clearTimer();
      rejectReady?.(new Error("ws: error"));
    }
  };

  ws.addEventListener("message", onMessage);
  ws.addEventListener("error", onError);

  return {
    ready,
    dispose: () => {
      clearTimer();
      ws.removeEventListener("message", onMessage);
      ws.removeEventListener("error", onError);
    },
    sendUpdate: (bytes) => {
      ws.send(JSON.stringify({ type: "update", data: bytesToBase64(bytes) }));
    },
  };
}

