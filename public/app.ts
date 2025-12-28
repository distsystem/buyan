import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { basicSetup } from "codemirror";
import { LoroExtensions } from "loro-codemirror";
import { LoroDoc } from "loro-crdt";

type ApiListResponse = { files: string[] };

type EditorSession = {
  dispose: () => void;
};

const repoFilterInput = document.querySelector<HTMLInputElement>("#repoFilter")!;
const repoListEl = document.querySelector<HTMLDivElement>("#repoList")!;
const collabListEl = document.querySelector<HTMLDivElement>("#collabList")!;
const newCollabNameInput = document.querySelector<HTMLInputElement>("#newCollabName")!;
const createCollabBtn = document.querySelector<HTMLButtonElement>("#createCollab")!;
const editorEl = document.querySelector<HTMLDivElement>("#editor")!;
const currentFileEl = document.querySelector<HTMLDivElement>("#currentFile")!;
const currentModeEl = document.querySelector<HTMLDivElement>("#currentMode")!;
const statusTextEl = document.querySelector<HTMLDivElement>("#statusText")!;

let repoFiles: string[] = [];
let collabFiles: string[] = [];
let currentSession: EditorSession | null = null;
let activeKey: string | null = null;
let sessionToken = 0;

function setStatus(text: string) {
  statusTextEl.textContent = text;
}

function setHeader(file: string, mode: string) {
  currentFileEl.textContent = file;
  currentModeEl.textContent = mode;
}

function setActive(key: string | null) {
  activeKey = key;
  for (const el of [...repoListEl.querySelectorAll<HTMLElement>("[data-key]")]) {
    el.classList.toggle("active", el.dataset.key === activeKey);
  }
  for (const el of [...collabListEl.querySelectorAll<HTMLElement>("[data-key]")]) {
    el.classList.toggle("active", el.dataset.key === activeKey);
  }
}

function startNewSession(): number {
  sessionToken += 1;
  editorEl.innerHTML = "";
  currentSession?.dispose();
  currentSession = null;
  return sessionToken;
}

function isActiveSession(token: number): boolean {
  return token === sessionToken;
}

async function apiGetJson<T>(pathname: string): Promise<T> {
  const res = await fetch(pathname, { headers: { accept: "application/json" } });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(text || `HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

async function apiPostJson<T>(pathname: string, body: unknown): Promise<T> {
  const res = await fetch(pathname, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(text || `HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

function base64ToBytes(b64: string): Uint8Array {
  const raw = atob(b64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    bytes[i] = raw.charCodeAt(i);
  }
  return bytes;
}

function bytesToBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 1) {
    s += String.fromCharCode(bytes[i]);
  }
  return btoa(s);
}

function createItem(key: string, label: string, badge: string, onClick: () => void): HTMLDivElement {
  const el = document.createElement("div");
  el.className = "item";
  el.dataset.key = key;

  const name = document.createElement("div");
  name.className = "mono";
  name.style.flex = "1";
  name.style.overflow = "hidden";
  name.style.textOverflow = "ellipsis";
  name.textContent = label;

  const b = document.createElement("div");
  b.className = "badge";
  b.textContent = badge;

  el.append(name, b);
  el.addEventListener("click", onClick);
  return el;
}

function renderLists() {
  const q = repoFilterInput.value.trim().toLowerCase();
  repoListEl.innerHTML = "";
  collabListEl.innerHTML = "";

  const filteredRepo = q ? repoFiles.filter((p) => p.toLowerCase().includes(q)) : repoFiles;
  for (const p of filteredRepo.slice(0, 500)) {
    const key = `repo:${p}`;
    repoListEl.append(
      createItem(key, p, "ro", () => {
        void openRepoFile(p);
      }),
    );
  }

  for (const p of collabFiles) {
    const key = `collab:${p}`;
    collabListEl.append(
      createItem(key, p, "rw", () => {
        void openCollabFile(p);
      }),
    );
  }

  setActive(activeKey);
}

async function refreshRepoList() {
  setStatus("加载仓库文件列表中…");
  try {
    const data = await apiGetJson<ApiListResponse>("/api/repo/list");
    repoFiles = data.files;
    setStatus(`仓库文件：${repoFiles.length} 个`);
  } catch (err) {
    repoFiles = [];
    setStatus(`仓库列表不可用：${String(err)}`);
  }
  renderLists();
}

async function refreshCollabList() {
  try {
    const data = await apiGetJson<ApiListResponse>("/api/collab/list");
    collabFiles = data.files;
  } catch (err) {
    collabFiles = [];
    setStatus(`协作列表不可用：${String(err)}`);
  }
  renderLists();
}

function mountCodeMirror(docText: string, readOnly: boolean, extraExtensions: any[] = []) {
  editorEl.innerHTML = "";
  const state = EditorState.create({
    doc: docText,
    extensions: [
      basicSetup,
      ...(readOnly ? [EditorState.readOnly.of(true), EditorView.editable.of(false)] : []),
      ...extraExtensions,
    ],
  });
  const view = new EditorView({ state, parent: editorEl });
  return view;
}

async function openRepoFile(relPath: string) {
  const token = startNewSession();
  setHeader(relPath, "repo(ro)");
  setActive(`repo:${relPath}`);
  setStatus("读取文件中…");

  const res = await fetch(`/api/repo/file?path=${encodeURIComponent(relPath)}`);
  if (!res.ok) {
    const text = await res.text();
    if (isActiveSession(token)) {
      setStatus(`读取失败：${text || res.status}`);
    }
    return;
  }
  const text = await res.text();
  if (!isActiveSession(token)) {
    return;
  }
  const view = mountCodeMirror(text, true);
  if (!isActiveSession(token)) {
    view.destroy();
    return;
  }
  currentSession = { dispose: () => view.destroy() };
  setStatus("只读模式");
}

async function openCollabFile(relPath: string) {
  const token = startNewSession();
  setHeader(relPath, "collab(rw)");
  setActive(`collab:${relPath}`);
  setStatus("连接协作会话中…");

  const doc = new LoroDoc();
  doc.setPeerId(Math.floor(Math.random() * Number.MAX_SAFE_INTEGER));

  const wsUrl = new URL("/ws", window.location.href);
  wsUrl.searchParams.set("path", relPath);
  const ws = new WebSocket(wsUrl);

  let ready = false;
  let view: EditorView | null = null;
  let unsubscribe: (() => void) | null = null;

  currentSession = {
    dispose: () => {
      unsubscribe?.();
      ws.close();
      view?.destroy();
    },
  };

  ws.addEventListener("message", (ev) => {
    if (typeof ev.data !== "string") {
      return;
    }
    let msg: { type: string; data?: string } | null = null;
    try {
      msg = JSON.parse(ev.data) as { type: string; data?: string };
    } catch {
      return;
    }
    if (!msg || !isActiveSession(token)) {
      return;
    }
    if (msg.type === "snapshot" && msg.data) {
      doc.import(base64ToBytes(msg.data));
      if (!ready) {
        ready = true;
        view = mountCodeMirror("", false, [LoroExtensions(doc)]);
        unsubscribe = doc.subscribeLocalUpdates((bytes) => {
          ws.send(JSON.stringify({ type: "update", data: bytesToBase64(bytes) }));
        });
        setStatus("已连接（POC：加入即发全量快照）");
      }
      return;
    }
    if (msg.type === "update" && msg.data) {
      doc.import(base64ToBytes(msg.data));
    }
  });

  ws.addEventListener("open", () => {
    if (isActiveSession(token)) {
      setStatus("等待服务端快照…");
    }
  });
  ws.addEventListener("close", () => {
    if (isActiveSession(token)) {
      setStatus("连接已关闭");
    }
  });
  ws.addEventListener("error", () => {
    if (isActiveSession(token)) {
      setStatus("连接错误");
    }
  });
}

repoFilterInput.addEventListener("input", () => renderLists());
createCollabBtn.addEventListener("click", () => {
  const raw = newCollabNameInput.value.trim();
  if (!raw) {
    return;
  }
  const p = raw.startsWith("collab/") ? raw : `collab/${raw}`;
  setStatus("创建协作文件中…");
  void apiPostJson("/api/collab/create", { path: p })
    .then(() => refreshCollabList())
    .then(() => {
      newCollabNameInput.value = "";
      setStatus("创建成功");
    })
    .catch((err) => setStatus(`创建失败：${String(err)}`));
});

void (async () => {
  await refreshCollabList();
  await refreshRepoList();
})();
