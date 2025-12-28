import { LoroDoc } from "loro-crdt";

import { base64ToBytes, bytesToBase64 } from "./base64";

export type CollabWsMessage =
  | { type: "snapshot"; data: string }
  | { type: "update"; data: string };

function isCollabWsMessage(obj: unknown): obj is CollabWsMessage {
  if (!obj || typeof obj !== "object") return false;
  const { type, data } = obj as Record<string, unknown>;
  return (type === "snapshot" || type === "update") && typeof data === "string";
}

export function parseCollabWsMessage(raw: string): CollabWsMessage | null {
  try {
    const obj = JSON.parse(raw);
    return isCollabWsMessage(obj) ? obj : null;
  } catch {
    return null;
  }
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

  let timer: ReturnType<typeof setTimeout> | undefined;
  if (options.timeoutMs != null) {
    timer = setTimeout(() => rejectReady?.(new Error("ws: timeout waiting for snapshot")), options.timeoutMs);
  }

  let isReady = false;
  const onMessage = (ev: MessageEvent) => {
    if (typeof ev.data !== "string") return;
    const msg = parseCollabWsMessage(ev.data);
    if (!msg) return;

    doc.import(base64ToBytes(msg.data));

    if (msg.type === "snapshot" && !isReady) {
      isReady = true;
      clearTimeout(timer);
      options.onReady?.();
      resolveReady?.();
    }
  };

  const onError = () => {
    if (!isReady) {
      clearTimeout(timer);
      rejectReady?.(new Error("ws: error"));
    }
  };

  ws.addEventListener("message", onMessage);
  ws.addEventListener("error", onError);

  return {
    ready,
    dispose: () => {
      clearTimeout(timer);
      ws.removeEventListener("message", onMessage);
      ws.removeEventListener("error", onError);
    },
    sendUpdate: (bytes) => {
      ws.send(JSON.stringify({ type: "update", data: bytesToBase64(bytes) }));
    },
  };
}

