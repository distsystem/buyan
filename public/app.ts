import { markdown } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { basicSetup } from "codemirror";
import { LoroExtensions } from "loro-codemirror";
import { LoroDoc } from "loro-crdt";

import { attachCollabWs } from "../shared/collabWs";
import { fetchJson, fetchText, postJson } from "../shared/http";

type ApiListResponse = { files: string[] };

type EditorSession = {
  dispose: () => void;
};

type RepoTreeNode = {
  dirs: Map<string, RepoTreeNode>;
  files: string[];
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
const toolbarEl = document.querySelector<HTMLDivElement>(".toolbar")!;

const markAsCollabBtn = document.createElement("button");
markAsCollabBtn.type = "button";
markAsCollabBtn.textContent = "标记为协作";
markAsCollabBtn.hidden = true;
toolbarEl.append(markAsCollabBtn);

let repoFiles: string[] = [];
let collabFiles: string[] = [];
let currentSession: EditorSession | null = null;
let activeKey: string | null = null;
let sessionToken = 0;
let headerMode: "repo" | "collab" | null = null;
let headerPath: string | null = null;
const repoDirOpen = new Map<string, boolean>();

function setStatus(text: string) {
  statusTextEl.textContent = text;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function setHeader(file: string, mode: string) {
  currentFileEl.textContent = file;
  currentModeEl.textContent = mode;
  headerPath = file;
  headerMode = mode.startsWith("repo") ? "repo" : mode.startsWith("collab") ? "collab" : null;
  markAsCollabBtn.hidden = headerMode !== "repo";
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

function createItem(
  key: string,
  label: string,
  badge: string,
  onClick: () => void,
  options: { indentLevel?: number; title?: string } = {},
): HTMLDivElement {
  const el = document.createElement("div");
  el.className = "item";
  el.dataset.key = key;
  if (options.indentLevel != null) {
    el.style.paddingLeft = `${10 + options.indentLevel * 14}px`;
  }

  const name = document.createElement("div");
  name.className = "itemName mono";
  name.textContent = label;
  if (options.title) {
    name.title = options.title;
  }

  const b = document.createElement("div");
  b.className = "badge";
  b.textContent = badge;

  el.append(name, b);
  el.addEventListener("click", onClick);
  return el;
}

function buildRepoTree(paths: string[]): RepoTreeNode {
  const root: RepoTreeNode = { dirs: new Map(), files: [] };
  for (const p of paths) {
    const parts = p.split("/");
    let node = root;
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      if (!part) {
        continue;
      }
      const isLeaf = i === parts.length - 1;
      if (isLeaf) {
        node.files.push(p);
        break;
      }
      let next = node.dirs.get(part);
      if (!next) {
        next = { dirs: new Map(), files: [] };
        node.dirs.set(part, next);
      }
      node = next;
    }
  }
  return root;
}

function isRepoDirOpen(dirPath: string, filterActive: boolean): boolean {
  if (repoDirOpen.has(dirPath)) {
    return repoDirOpen.get(dirPath) ?? false;
  }
  return filterActive;
}

function renderRepoTree(
  node: RepoTreeNode,
  dirPath: string,
  indentLevel: number,
  collabSet: Set<string>,
  filterActive: boolean,
) {
  const dirNames = [...node.dirs.keys()].sort((a, b) => a.localeCompare(b));
  for (const name of dirNames) {
    const child = node.dirs.get(name);
    if (!child) {
      continue;
    }
    const childPath = dirPath ? `${dirPath}/${name}` : name;
    const isOpen = isRepoDirOpen(childPath, filterActive);
    repoListEl.append(
      createItem(
        childPath,
        `${isOpen ? "▾" : "▸"} ${name}`,
        "dir",
        () => {
          repoDirOpen.set(childPath, !isOpen);
          renderLists();
        },
        { indentLevel: indentLevel },
      ),
    );
    if (isOpen) {
      renderRepoTree(child, childPath, indentLevel + 1, collabSet, filterActive);
    }
  }

  const files = [...node.files].sort((a, b) => a.localeCompare(b));
  for (const filePath of files) {
    const baseName = filePath.split("/").pop() || filePath;
    const isCollab = collabSet.has(filePath);
    repoListEl.append(
      createItem(
        filePath,
        baseName,
        isCollab ? "rw" : "ro",
        () => {
          void (isCollab ? openCollabFile(filePath) : openRepoFile(filePath));
        },
        { indentLevel: indentLevel, title: filePath },
      ),
    );
  }
}

function renderLists() {
  const q = repoFilterInput.value.trim().toLowerCase();
  repoListEl.innerHTML = "";
  collabListEl.innerHTML = "";

  const collabSet = new Set(collabFiles);
  const filteredRepo = q ? repoFiles.filter((p) => p.toLowerCase().includes(q)) : repoFiles;
  const repoTreePaths = filteredRepo.slice(0, 5_000);
  const tree = buildRepoTree(repoTreePaths);
  renderRepoTree(tree, "", 0, collabSet, Boolean(q));

  for (const p of collabFiles) {
    const key = p;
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
    const data = await fetchJson<ApiListResponse>("/api/repo/list");
    repoFiles = data.files;
    setStatus(`仓库文件：${repoFiles.length} 个`);
  } catch (err) {
    repoFiles = [];
    setStatus(`仓库列表不可用：${errorMessage(err)}`);
  }
  renderLists();
}

async function refreshCollabList() {
  try {
    const data = await fetchJson<ApiListResponse>("/api/collab/list");
    collabFiles = data.files;
  } catch (err) {
    collabFiles = [];
    setStatus(`协作列表不可用：${errorMessage(err)}`);
  }
  renderLists();
}

async function registerCollabPath(relPath: string) {
  await postJson<unknown>("/api/collab/create", { path: relPath });
  await refreshCollabList();
}

function languageExtensionsForDocPath(filePath: string): any[] {
  const p = filePath.toLowerCase();
  if (p.endsWith(".md") || p.endsWith(".markdown") || p.endsWith(".mdx")) {
    return [markdown()];
  }
  return [];
}

function mountCodeMirror(
  docText: string,
  readOnly: boolean,
  filePath: string,
  extraExtensions: any[] = [],
) {
  editorEl.innerHTML = "";
  const state = EditorState.create({
    doc: docText,
    extensions: [
      basicSetup,
      ...languageExtensionsForDocPath(filePath),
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
  setActive(relPath);
  setStatus("读取文件中…");

  try {
    const text = await fetchText(`/api/repo/file?path=${encodeURIComponent(relPath)}`);
    if (!isActiveSession(token)) {
      return;
    }
    const view = mountCodeMirror(text, true, relPath);
    if (!isActiveSession(token)) {
      view.destroy();
      return;
    }
    currentSession = { dispose: () => view.destroy() };
    setStatus("只读模式");
  } catch (err) {
    if (isActiveSession(token)) {
      setStatus(`读取失败：${errorMessage(err)}`);
    }
  }
}

async function openCollabFile(relPath: string) {
  const token = startNewSession();
  setHeader(relPath, "collab(rw)");
  setActive(relPath);
  setStatus("连接协作会话中…");

  const doc = new LoroDoc();
  doc.setPeerId(Math.floor(Math.random() * Number.MAX_SAFE_INTEGER));

  const wsUrl = new URL("/ws", window.location.href);
  wsUrl.searchParams.set("path", relPath);
  const ws = new WebSocket(wsUrl);

  let view: EditorView | null = null;
  let unsubscribe: (() => void) | null = null;
  let collab: ReturnType<typeof attachCollabWs> | null = null;
  collab = attachCollabWs(ws, doc, {
    onReady: () => {
      if (!isActiveSession(token)) {
        return;
      }
      view = mountCodeMirror("", false, relPath, [LoroExtensions(doc)]);
      unsubscribe = doc.subscribeLocalUpdates((bytes) => {
        collab?.sendUpdate(bytes);
      });
      setStatus("已连接（POC：加入即发全量快照）");
    },
  });

  currentSession = {
    dispose: () => {
      unsubscribe?.();
      collab?.dispose();
      ws.close();
      view?.destroy();
    },
  };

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
  void postJson<unknown>("/api/collab/create", { path: p })
    .then(() => refreshCollabList())
    .then(() => {
      newCollabNameInput.value = "";
      setStatus("创建成功");
    })
    .catch((err) => setStatus(`创建失败：${errorMessage(err)}`));
});

markAsCollabBtn.addEventListener("click", () => {
  const p = headerPath;
  if (!p || headerMode !== "repo") {
    return;
  }
  markAsCollabBtn.disabled = true;
  setStatus("标记协作文件中…");
  void registerCollabPath(p)
    .then(() => openCollabFile(p))
    .catch((err) => setStatus(`标记失败：${errorMessage(err)}`))
    .finally(() => {
      markAsCollabBtn.disabled = false;
    });
});

void (async () => {
  await refreshCollabList();
  await refreshRepoList();
})();
