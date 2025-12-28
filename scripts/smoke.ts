import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

import { LoroDoc } from "loro-crdt";

function pickPort(): number {
  return Math.floor(20_000 + Math.random() * 20_000);
}

async function run(cmd: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: "inherit", env });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`${cmd} exited with code ${code}`));
    });
  });
}

async function fetchJson(url: string, init?: RequestInit): Promise<unknown> {
  const res = await fetch(url, init);
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${res.status} ${text}`);
  }
  return text ? JSON.parse(text) : null;
}

async function waitUntilReady(baseUrl: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    try {
      await fetchJson(`${baseUrl}/api/collab/list`);
      return;
    } catch {
      await sleep(150);
    }
  }
  throw new Error("server did not become ready in time");
}

type WsClient = {
  ws: WebSocket;
  doc: LoroDoc;
};

async function connectWs(wsUrl: string): Promise<WsClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const doc = new LoroDoc();
    doc.setPeerId(Math.floor(Math.random() * Number.MAX_SAFE_INTEGER));

    const timer = setTimeout(() => reject(new Error("ws: timeout waiting for snapshot")), 2_000);

    ws.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("ws: error"));
    });

    ws.addEventListener("message", (ev) => {
      if (typeof ev.data !== "string") {
        return;
      }
      const raw = ev.data;
      const msg = JSON.parse(raw) as { type: string; data?: string };
      if (msg.type === "snapshot" && msg.data) {
        doc.import(Buffer.from(msg.data, "base64"));
        clearTimeout(timer);
        resolve({ ws, doc });
        return;
      }
      if (msg.type === "update" && msg.data) {
        doc.import(Buffer.from(msg.data, "base64"));
      }
    });
  });
}

async function main() {
  const port = pickPort();
  const baseUrl = `http://localhost:${port}`;
  const originalRegistry = await fs.readFile("collab.json", "utf8").catch(() => null);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PORT: String(port),
    REPO_DIR: process.env.REPO_DIR ?? process.cwd(),
  };

  await run("cargo", ["build"], env);
  const exe = process.platform === "win32" ? "buyan.exe" : "buyan";
  const server = spawn(`target/debug/${exe}`, { stdio: "inherit", env });

  let isDone = false;
  const cleanup = async () => {
    if (isDone) {
      return;
    }
    isDone = true;
    server.kill("SIGTERM");
    await sleep(200);
    server.kill("SIGKILL");
    if (originalRegistry != null) {
      await fs.writeFile("collab.json", originalRegistry, "utf8");
    }
  };

  process.on("SIGINT", () => {
    void cleanup();
  });
  process.on("SIGTERM", () => {
    void cleanup();
  });

  try {
    await waitUntilReady(baseUrl);
    const repoList = (await fetchJson(`${baseUrl}/api/repo/list`)) as { files: unknown };
    if (!repoList || !Array.isArray(repoList.files)) {
      throw new Error("repo list: unexpected response");
    }

    const collabPath = `collab/smoke-${Date.now()}.md`;
    await fetchJson(`${baseUrl}/api/collab/create`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: collabPath }),
    });

    const wsUrl = `ws://localhost:${port}/ws?path=${encodeURIComponent(collabPath)}`;
    const a = await connectWs(wsUrl);
    const b = await connectWs(wsUrl);

    const vv = a.doc.oplogVersion();
    a.doc.getText("codemirror").update("hello from smoke");
    a.doc.commit();
    const updateBytes = a.doc.export({ mode: "update", from: vv });
    a.ws.send(JSON.stringify({ type: "update", data: Buffer.from(updateBytes).toString("base64") }));

    await sleep(500);
    const textB = b.doc.getText("codemirror").toString();
    if (textB !== "hello from smoke") {
      throw new Error(`ws sync mismatch: ${JSON.stringify(textB)}`);
    }

    a.ws.close();
    b.ws.close();
  } finally {
    await cleanup();
  }
}

void main();
