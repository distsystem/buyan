import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as path from "node:path";

import { LoroDoc } from "loro-crdt";
import { WebSocket, WebSocketServer } from "ws";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

type CollabRegistryFile = {
  files: string[];
};

const MAX_TEXT_BYTES = 1_000_000;
const PUBLIC_DIR = path.resolve(process.cwd(), "public");
const COLLAb_REGISTRY_PATH = path.resolve(process.cwd(), "collab.json");

function parseRelativePosixPath(input: string): string {
  if (!input) {
    throw new Error("path is required");
  }
  if (input.includes("\0")) {
    throw new Error("path contains NUL byte");
  }
  if (input.includes("\\")) {
    throw new Error("path contains backslash");
  }
  if (input.startsWith("/")) {
    throw new Error("path must be relative");
  }

  const normalized = path.posix.normalize(input);
  if (normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    throw new Error("path escapes root");
  }
  if (normalized.endsWith("/")) {
    throw new Error("path must not be a directory");
  }
  return normalized;
}

function validateCollabPath(input: string): string {
  const p = parseRelativePosixPath(input);
  if (!p.startsWith("collab/")) {
    throw new Error("collab path must start with collab/");
  }
  const rest = p.slice("collab/".length);
  if (!rest) {
    throw new Error("collab path is incomplete");
  }
  const segments = rest.split("/");
  for (const seg of segments) {
    if (!seg) {
      throw new Error("collab path contains empty segment");
    }
    if (!/^[a-zA-Z0-9._-]+$/.test(seg)) {
      throw new Error("collab path contains invalid characters");
    }
  }
  return p;
}

function sendJson(res: http.ServerResponse, status: number, body: Json): void {
  const bytes = Buffer.from(JSON.stringify(body));
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("content-length", String(bytes.length));
  res.end(bytes);
}

function sendText(
  res: http.ServerResponse,
  status: number,
  body: string,
  contentType = "text/plain; charset=utf-8",
): void {
  const bytes = Buffer.from(body);
  res.statusCode = status;
  res.setHeader("content-type", contentType);
  res.setHeader("content-length", String(bytes.length));
  res.end(bytes);
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    const size = chunks.reduce((acc, b) => acc + b.length, 0);
    if (size > 256_000) {
      throw new Error("request body too large");
    }
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) {
    throw new Error("empty body");
  }
  return JSON.parse(raw);
}

async function readCollabRegistryFile(): Promise<CollabRegistryFile> {
  try {
    const raw = await fs.readFile(COLLAb_REGISTRY_PATH, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "files" in parsed &&
      Array.isArray((parsed as { files: unknown }).files)
    ) {
      const files = (parsed as { files: unknown[] }).files.filter(
        (p): p is string => typeof p === "string",
      );
      return { files };
    }
    return { files: [] };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { files: [] };
    }
    throw err;
  }
}

async function writeCollabRegistryFile(files: readonly string[]): Promise<void> {
  const tmp = `${COLLAb_REGISTRY_PATH}.tmp-${process.pid}-${Date.now()}`;
  const body = JSON.stringify({ files }, null, 2) + "\n";
  await fs.writeFile(tmp, body, "utf8");
  await fs.rename(tmp, COLLAb_REGISTRY_PATH);
}

async function gitLsFiles(repoDir: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", repoDir, "ls-files"], { timeout: 10_000 }, (err, stdout) => {
      if (err) {
        reject(err);
        return;
      }
      const files = stdout
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
      resolve(files);
    });
  });
}

async function readRepoTextFile(repoDir: string, relPath: string): Promise<string> {
  const safe = parseRelativePosixPath(relPath);
  const absPath = path.resolve(repoDir, safe);
  const rel = path.relative(repoDir, absPath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("path escapes repo");
  }

  const st = await fs.stat(absPath);
  if (!st.isFile()) {
    throw new Error("not a file");
  }
  if (st.size > MAX_TEXT_BYTES) {
    const err = new Error("file too large");
    (err as NodeJS.ErrnoException).code = "ETOOBIG";
    throw err;
  }
  return fs.readFile(absPath, "utf8");
}

function guessContentType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".js":
      return "text/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".map":
      return "application/json; charset=utf-8";
    case ".wasm":
      return "application/wasm";
    case ".json":
      return "application/json; charset=utf-8";
    default:
      return "application/octet-stream";
  }
}

type DocEntry = {
  doc: LoroDoc;
};

class AppState {
  readonly collabFiles = new Set<string>();
  readonly docs = new Map<string, DocEntry>();
  readonly rooms = new Map<string, Set<WebSocket>>();
  repoDir: string | null;

  constructor(repoDir: string | null) {
    this.repoDir = repoDir;
  }

  async loadRegistry(): Promise<void> {
    const registry = await readCollabRegistryFile();
    this.collabFiles.clear();
    for (const p of registry.files) {
      try {
        const validated = validateCollabPath(p);
        this.collabFiles.add(validated);
      } catch {
        // Ignore invalid entries.
      }
    }
  }

  async persistRegistry(): Promise<void> {
    await writeCollabRegistryFile([...this.collabFiles].sort());
  }

  getOrCreateDocForPath(relPath: string): Promise<LoroDoc> {
    const docId = relPath;
    const existing = this.docs.get(docId);
    if (existing) {
      return Promise.resolve(existing.doc);
    }
    return this.createDoc(relPath).then((doc) => {
      this.docs.set(docId, { doc });
      return doc;
    });
  }

  private async createDoc(relPath: string): Promise<LoroDoc> {
    const doc = new LoroDoc();
    doc.setPeerId("0");

    let initial = "";
    if (this.repoDir) {
      try {
        initial = await readRepoTextFile(this.repoDir, relPath);
      } catch {
        // Missing or unreadable file initializes as empty.
      }
    }

    if (initial) {
      doc.getText("codemirror").update(initial);
      doc.commit();
    }

    return doc;
  }

  addToRoom(relPath: string, ws: WebSocket): void {
    const room = this.rooms.get(relPath) ?? new Set<WebSocket>();
    room.add(ws);
    this.rooms.set(relPath, room);
  }

  removeFromRoom(relPath: string, ws: WebSocket): void {
    const room = this.rooms.get(relPath);
    if (!room) {
      return;
    }
    room.delete(ws);
    if (room.size === 0) {
      this.rooms.delete(relPath);
    }
  }

  broadcast(relPath: string, sender: WebSocket, payload: string): void {
    const room = this.rooms.get(relPath);
    if (!room) {
      return;
    }
    for (const ws of room) {
      if (ws === sender) {
        continue;
      }
      if (ws.readyState !== WebSocket.OPEN) {
        continue;
      }
      ws.send(payload);
    }
  }
}

async function handleApi(
  state: AppState,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
): Promise<void> {
  const pathname = url.pathname;

  if (pathname === "/api/repo/list" && req.method === "GET") {
    if (!state.repoDir) {
      sendJson(res, 500, { error: "REPO_DIR is not set" });
      return;
    }
    try {
      const files = await gitLsFiles(state.repoDir);
      sendJson(res, 200, { files });
    } catch (err) {
      sendJson(res, 500, { error: String(err) });
    }
    return;
  }

  if (pathname === "/api/repo/file" && req.method === "GET") {
    if (!state.repoDir) {
      sendJson(res, 500, { error: "REPO_DIR is not set" });
      return;
    }
    const p = url.searchParams.get("path") ?? "";
    try {
      const text = await readRepoTextFile(state.repoDir, p);
      sendText(res, 200, text);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ETOOBIG") {
        sendJson(res, 413, { error: "file too large" });
        return;
      }
      sendJson(res, 400, { error: String(err) });
    }
    return;
  }

  if (pathname === "/api/collab/list" && req.method === "GET") {
    sendJson(res, 200, { files: [...state.collabFiles].sort() });
    return;
  }

  if (pathname === "/api/collab/create" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const rawPath =
        typeof body === "object" && body !== null && "path" in body ? (body as any).path : "";
      const collabPath = validateCollabPath(String(rawPath));

      if (state.collabFiles.has(collabPath)) {
        sendJson(res, 409, { error: "already exists" });
        return;
      }

      state.collabFiles.add(collabPath);
      await state.persistRegistry();
      sendJson(res, 200, { ok: true });
    } catch (err) {
      sendJson(res, 400, { error: String(err) });
    }
    return;
  }

  sendJson(res, 404, { error: "not found" });
}

async function handleStatic(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
): Promise<void> {
  if (req.method !== "GET" && req.method !== "HEAD") {
    sendText(res, 405, "Method Not Allowed");
    return;
  }

  let pathname = url.pathname;
  if (pathname === "/") {
    pathname = "/index.html";
  }

  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    sendText(res, 400, "Bad Request");
    return;
  }

  const absPath = path.resolve(PUBLIC_DIR, `.${decoded}`);
  const rel = path.relative(PUBLIC_DIR, absPath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    sendText(res, 404, "Not Found");
    return;
  }

  try {
    const st = await fs.stat(absPath);
    if (!st.isFile()) {
      sendText(res, 404, "Not Found");
      return;
    }
    res.statusCode = 200;
    res.setHeader("content-type", guessContentType(absPath));
    res.setHeader("content-length", String(st.size));
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    const stream = createReadStream(absPath);
    stream.on("error", () => sendText(res, 500, "Internal Server Error"));
    stream.pipe(res);
  } catch {
    sendText(res, 404, "Not Found");
  }
}

function parseWsMessage(raw: string): { type: string; data?: string } | null {
  try {
    const obj = JSON.parse(raw) as unknown;
    if (typeof obj !== "object" || obj === null) {
      return null;
    }
    const type = (obj as any).type;
    const data = (obj as any).data;
    if (typeof type !== "string") {
      return null;
    }
    return { type, data: typeof data === "string" ? data : undefined };
  } catch {
    return null;
  }
}

async function handleWsConnection(state: AppState, ws: WebSocket, req: http.IncomingMessage) {
  const host = req.headers.host ?? "localhost";
  const url = new URL(req.url ?? "", `http://${host}`);
  const rawPath = url.searchParams.get("path") ?? "";

  let collabPath: string;
  try {
    collabPath = validateCollabPath(rawPath);
  } catch (err) {
    ws.close(1008, String(err));
    return;
  }

  if (!state.collabFiles.has(collabPath)) {
    ws.close(1008, "not a collab file");
    return;
  }

  state.addToRoom(collabPath, ws);
  ws.on("close", () => state.removeFromRoom(collabPath, ws));

  const doc = await state.getOrCreateDocForPath(collabPath);
  const snapshot = doc.export({ mode: "snapshot" });
  ws.send(
    JSON.stringify({
      type: "snapshot",
      data: Buffer.from(snapshot).toString("base64"),
    }),
  );

  ws.on("message", (data) => {
    const raw = typeof data === "string" ? data : data.toString("utf8");
    const msg = parseWsMessage(raw);
    if (!msg || msg.type !== "update" || !msg.data) {
      return;
    }
    const bytes = Buffer.from(msg.data, "base64");
    try {
      doc.import(bytes);
    } catch {
      return;
    }
    state.broadcast(collabPath, ws, raw);
  });
}

async function main() {
  const repoDir = process.env.REPO_DIR ? path.resolve(process.env.REPO_DIR) : null;
  const state = new AppState(repoDir);
  await state.loadRegistry();

  const server = http.createServer((req, res) => {
    if (!req.url) {
      sendText(res, 400, "Bad Request");
      return;
    }

    const host = req.headers.host ?? "localhost";
    const url = new URL(req.url, `http://${host}`);
    if (url.pathname.startsWith("/api/")) {
      void handleApi(state, req, res, url);
      return;
    }
    void handleStatic(req, res, url);
  });

  const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 2_000_000 });
  wss.on("connection", (ws, req) => {
    void handleWsConnection(state, ws, req).catch((err) => {
      ws.close(1011, String(err));
    });
  });

  const port = Number(process.env.PORT ?? "8787");
  server.listen(port, "0.0.0.0", () => {
    console.log(`Listening on http://localhost:${port}`);
  });
}

void main();
