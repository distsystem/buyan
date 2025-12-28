import { LoroDoc } from "loro-crdt";
import { decode, encode } from "@msgpack/msgpack";

export type CollabWsMessage =
  | { type: "snapshot"; data: Uint8Array }
  | { type: "update"; data: Uint8Array };

function isCollabWsMessage(obj: unknown): obj is CollabWsMessage {
  if (!obj || typeof obj !== "object") return false;
  const { type, data } = obj as Record<string, unknown>;
  return (type === "snapshot" || type === "update") && data instanceof Uint8Array;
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
  ws.binaryType = "arraybuffer";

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
    if (!(ev.data instanceof ArrayBuffer)) return;
    const obj = decode(new Uint8Array(ev.data));
    if (!isCollabWsMessage(obj)) return;

    doc.import(obj.data);

    if (obj.type === "snapshot" && !isReady) {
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
      ws.send(encode({ type: "update", data: bytes }));
    },
  };
}
