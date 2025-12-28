import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

import { LoroDoc } from "loro-crdt";

import { attachCollabWs } from "../shared/collabWs";
import { fetchJson, postJson } from "../shared/http";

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
  collab: { ready: Promise<void>; dispose: () => void; sendUpdate: (bytes: Uint8Array) => void };
};

async function connectWs(wsUrl: string): Promise<WsClient> {
  const ws = new WebSocket(wsUrl);
  const doc = new LoroDoc();
  doc.setPeerId(Math.floor(Math.random() * Number.MAX_SAFE_INTEGER));

  const collab = attachCollabWs(ws, doc, { timeoutMs: 2_000 });
  try {
    await collab.ready;
  } catch (err) {
    collab.dispose();
    ws.close();
    throw err;
  }
  return { ws, doc, collab };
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
    await postJson<unknown>(`${baseUrl}/api/collab/create`, { path: collabPath });

    const wsUrl = `ws://localhost:${port}/ws?path=${encodeURIComponent(collabPath)}`;
    const a = await connectWs(wsUrl);
    const b = await connectWs(wsUrl);

    const vv = a.doc.oplogVersion();
    a.doc.getText("codemirror").update("hello from smoke");
    a.doc.commit();
    const updateBytes = a.doc.export({ mode: "update", from: vv });
    a.collab.sendUpdate(updateBytes);

    await sleep(500);
    const textB = b.doc.getText("codemirror").toString();
    if (textB !== "hello from smoke") {
      throw new Error(`ws sync mismatch: ${JSON.stringify(textB)}`);
    }

    a.collab.dispose();
    b.collab.dispose();
    a.ws.close();
    b.ws.close();
  } finally {
    await cleanup();
  }
}

void main();
