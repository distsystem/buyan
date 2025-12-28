import { markdown } from "@codemirror/lang-markdown";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { basicSetup } from "codemirror";
import { LoroExtensions } from "loro-codemirror";
import { LoroDoc } from "loro-crdt";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createRoot } from "react-dom/client";

import { attachCollabWs } from "../shared/collabWs";
import { fetchJson, fetchText, postJson } from "../shared/http";

type ApiListResponse = { files: string[] };

type RepoTreeNode = {
  dirs: Map<string, RepoTreeNode>;
  files: string[];
};

type Selection = { kind: "repo" | "collab"; path: string };

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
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

function languageExtensionsForDocPath(filePath: string): Extension[] {
  const p = filePath.toLowerCase();
  if (p.endsWith(".md") || p.endsWith(".markdown") || p.endsWith(".mdx")) {
    return [markdown()];
  }
  return [];
}

function mountCodeMirror(
  container: HTMLDivElement,
  docText: string,
  readOnly: boolean,
  filePath: string,
  extraExtensions: Extension[] = [],
): EditorView {
  container.innerHTML = "";
  const state = EditorState.create({
    doc: docText,
    extensions: [
      basicSetup,
      ...languageExtensionsForDocPath(filePath),
      ...(readOnly ? [EditorState.readOnly.of(true), EditorView.editable.of(false)] : []),
      ...extraExtensions,
    ],
  });
  return new EditorView({ state, parent: container });
}

type ListItemProps = {
  itemKey: string;
  label: string;
  badge: string;
  isActive: boolean;
  indentLevel?: number;
  title?: string;
  onClick: () => void;
};

function ListItem(props: ListItemProps) {
  const { itemKey, label, badge, isActive, indentLevel, title, onClick } = props;
  const style: CSSProperties = {};
  if (indentLevel != null) {
    style.paddingLeft = `${10 + indentLevel * 14}px`;
  }
  return (
    <div className={`item${isActive ? " active" : ""}`} data-key={itemKey} style={style} onClick={onClick}>
      <div className="itemName mono" title={title}>
        {label}
      </div>
      <div className="badge">{badge}</div>
    </div>
  );
}

type RepoTreeProps = {
  node: RepoTreeNode;
  dirPath: string;
  indentLevel: number;
  collabSet: Set<string>;
  filterActive: boolean;
  openState: Record<string, boolean>;
  activeKey: string | null;
  onToggleDir: (dirPath: string, nextOpen: boolean) => void;
  onOpenFile: (path: string, kindHint: "repo" | "collab") => void;
};

function RepoTree(props: RepoTreeProps) {
  const { node, dirPath, indentLevel, collabSet, filterActive, openState, activeKey, onToggleDir, onOpenFile } =
    props;

  const dirNames = [...node.dirs.keys()].sort((a, b) => a.localeCompare(b));
  const filePaths = [...node.files].sort((a, b) => a.localeCompare(b));

  return (
    <>
      {dirNames.map((name) => {
        const child = node.dirs.get(name);
        if (!child) {
          return null;
        }
        const childPath = dirPath ? `${dirPath}/${name}` : name;
        const isOpen = Object.prototype.hasOwnProperty.call(openState, childPath)
          ? openState[childPath]
          : filterActive;
        return (
          <Fragment key={childPath}>
            <ListItem
              itemKey={childPath}
              label={`${isOpen ? "▾" : "▸"} ${name}`}
              badge="dir"
              isActive={false}
              indentLevel={indentLevel}
              onClick={() => onToggleDir(childPath, !isOpen)}
            />
            {isOpen ? (
              <RepoTree
                node={child}
                dirPath={childPath}
                indentLevel={indentLevel + 1}
                collabSet={collabSet}
                filterActive={filterActive}
                openState={openState}
                activeKey={activeKey}
                onToggleDir={onToggleDir}
                onOpenFile={onOpenFile}
              />
            ) : null}
          </Fragment>
        );
      })}
      {filePaths.map((filePath) => {
        const baseName = filePath.split("/").pop() || filePath;
        const isCollab = collabSet.has(filePath);
        return (
          <ListItem
            key={filePath}
            itemKey={filePath}
            label={baseName}
            badge={isCollab ? "rw" : "ro"}
            isActive={activeKey === filePath}
            indentLevel={indentLevel}
            title={filePath}
            onClick={() => onOpenFile(filePath, isCollab ? "collab" : "repo")}
          />
        );
      })}
    </>
  );
}

function App() {
  const [repoFiles, setRepoFiles] = useState<string[]>([]);
  const [collabFiles, setCollabFiles] = useState<string[]>([]);
  const [repoFilter, setRepoFilter] = useState("");
  const [newCollabName, setNewCollabName] = useState("");
  const [selection, setSelection] = useState<Selection | null>(null);
  const [status, setStatus] = useState("准备就绪");
  const [repoDirOpen, setRepoDirOpen] = useState<Record<string, boolean>>({});
  const [isCreatingCollab, setIsCreatingCollab] = useState(false);
  const [isMarkingCollab, setIsMarkingCollab] = useState(false);
  const editorContainerRef = useRef<HTMLDivElement | null>(null);
  const sessionTokenRef = useRef(0);

  const refreshCollabList = useCallback(async () => {
    try {
      const data = await fetchJson<ApiListResponse>("/api/collab/list");
      setCollabFiles(data.files);
    } catch (err) {
      setCollabFiles([]);
      setStatus(`协作列表不可用：${errorMessage(err)}`);
    }
  }, []);

  const refreshRepoList = useCallback(async () => {
    setStatus("加载仓库文件列表中…");
    try {
      const data = await fetchJson<ApiListResponse>("/api/repo/list");
      setRepoFiles(data.files);
      setStatus(`仓库文件：${data.files.length} 个`);
    } catch (err) {
      setRepoFiles([]);
      setStatus(`仓库列表不可用：${errorMessage(err)}`);
    }
  }, []);

  const createOrRegisterCollabPath = useCallback(
    async (path: string) => {
      await postJson<unknown>("/api/collab/create", { path });
      await refreshCollabList();
    },
    [refreshCollabList],
  );

  useEffect(() => {
    void (async () => {
      await refreshCollabList();
      await refreshRepoList();
    })();
  }, [refreshCollabList, refreshRepoList]);

  const collabSet = useMemo(() => new Set(collabFiles), [collabFiles]);
  const activeKey = selection?.path ?? null;
  const currentFile = selection?.path ?? "";
  const currentMode = selection?.kind === "repo" ? "repo(ro)" : selection?.kind === "collab" ? "collab(rw)" : "";
  const filterQuery = repoFilter.trim().toLowerCase();
  const filterActive = filterQuery.length > 0;
  const repoTree = useMemo(() => {
    const filtered = filterQuery ? repoFiles.filter((p) => p.toLowerCase().includes(filterQuery)) : repoFiles;
    return buildRepoTree(filtered.slice(0, 5_000));
  }, [repoFiles, filterQuery]);

  useEffect(() => {
    sessionTokenRef.current += 1;
    const token = sessionTokenRef.current;
    const isActive = () => sessionTokenRef.current === token;
    const container = editorContainerRef.current;
    if (!container) {
      return;
    }

    container.innerHTML = "";
    if (!selection) {
      return;
    }

    if (selection.kind === "repo") {
      setStatus("读取文件中…");
      const abort = new AbortController();
      let view: EditorView | null = null;
      void (async () => {
        try {
          const text = await fetchText(`/api/repo/file?path=${encodeURIComponent(selection.path)}`, {
            signal: abort.signal,
          });
          if (!isActive()) {
            return;
          }
          view = mountCodeMirror(container, text, true, selection.path);
          setStatus("只读模式");
        } catch (err) {
          if (isActive() && !(err instanceof DOMException && err.name === "AbortError")) {
            setStatus(`读取失败：${errorMessage(err)}`);
          }
        }
      })();

      return () => {
        abort.abort();
        view?.destroy();
      };
    }

    setStatus("连接协作会话中…");
    const doc = new LoroDoc();
    doc.setPeerId(Math.floor(Math.random() * Number.MAX_SAFE_INTEGER));

    const wsUrl = new URL("/ws", window.location.href);
    wsUrl.searchParams.set("path", selection.path);
    const ws = new WebSocket(wsUrl);

    let view: EditorView | null = null;
    let unsubscribe: (() => void) | null = null;
    const collab = attachCollabWs(ws, doc, {
      onReady: () => {
        if (!isActive()) {
          return;
        }
        view = mountCodeMirror(container, "", false, selection.path, [LoroExtensions(doc)]);
        unsubscribe = doc.subscribeLocalUpdates((bytes) => {
          collab.sendUpdate(bytes);
        });
        setStatus("已连接（POC：加入即发全量快照）");
      },
    });

    const onOpen = () => {
      if (isActive()) {
        setStatus("等待服务端快照…");
      }
    };
    const onClose = () => {
      if (isActive()) {
        setStatus("连接已关闭");
      }
    };
    const onError = () => {
      if (isActive()) {
        setStatus("连接错误");
      }
    };

    ws.addEventListener("open", onOpen);
    ws.addEventListener("close", onClose);
    ws.addEventListener("error", onError);

    return () => {
      ws.removeEventListener("open", onOpen);
      ws.removeEventListener("close", onClose);
      ws.removeEventListener("error", onError);
      unsubscribe?.();
      collab.dispose();
      ws.close();
      view?.destroy();
    };
  }, [selection]);

  const onOpenFromRepo = useCallback(
    (path: string, kindHint: "repo" | "collab") => {
      if (kindHint === "collab" || collabSet.has(path)) {
        setSelection({ kind: "collab", path });
        return;
      }
      setSelection({ kind: "repo", path });
    },
    [collabSet],
  );

  const onToggleDir = useCallback((dirPath: string, nextOpen: boolean) => {
    setRepoDirOpen((prev) => ({ ...prev, [dirPath]: nextOpen }));
  }, []);

  const onCreateCollab = useCallback(async () => {
    const raw = newCollabName.trim();
    if (!raw) {
      return;
    }
    const path = raw.startsWith("collab/") ? raw : `collab/${raw}`;
    setIsCreatingCollab(true);
    setStatus("创建协作文件中…");
    try {
      await createOrRegisterCollabPath(path);
      setNewCollabName("");
      setStatus("创建成功");
    } catch (err) {
      setStatus(`创建失败：${errorMessage(err)}`);
    } finally {
      setIsCreatingCollab(false);
    }
  }, [createOrRegisterCollabPath, newCollabName]);

  const onMarkAsCollab = useCallback(async () => {
    if (!selection || selection.kind !== "repo") {
      return;
    }
    const path = selection.path;
    setIsMarkingCollab(true);
    setStatus("标记协作文件中…");
    try {
      await createOrRegisterCollabPath(path);
      setSelection({ kind: "collab", path });
    } catch (err) {
      setStatus(`标记失败：${errorMessage(err)}`);
    } finally {
      setIsMarkingCollab(false);
    }
  }, [createOrRegisterCollabPath, selection]);

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="section">
          <h3>Repo Files</h3>
          <div className="row">
            <input
              value={repoFilter}
              placeholder="过滤 / 搜索…"
              onChange={(ev) => setRepoFilter(ev.target.value)}
            />
          </div>
          <div className="list">
            <RepoTree
              node={repoTree}
              dirPath=""
              indentLevel={0}
              collabSet={collabSet}
              filterActive={filterActive}
              openState={repoDirOpen}
              activeKey={activeKey}
              onToggleDir={onToggleDir}
              onOpenFile={onOpenFromRepo}
            />
          </div>
        </div>

        <div className="section">
          <h3>Collab Files</h3>
          <div className="row">
            <input
              value={newCollabName}
              placeholder="例如: note.md"
              onChange={(ev) => setNewCollabName(ev.target.value)}
            />
            <button type="button" disabled={isCreatingCollab} onClick={() => void onCreateCollab()}>
              创建
            </button>
          </div>
          <div className="list">
            {collabFiles.map((p) => (
              <ListItem
                key={p}
                itemKey={p}
                label={p}
                badge="rw"
                isActive={activeKey === p}
                onClick={() => setSelection({ kind: "collab", path: p })}
              />
            ))}
          </div>
          <div className="note">
            只允许 <span className="mono">collab/</span> 前缀
          </div>
        </div>
      </aside>

      <main className="main">
        <div className="toolbar">
          <div className="mono currentFile">{currentFile}</div>
          <div className="badge">{currentMode}</div>
          {selection?.kind === "repo" ? (
            <button type="button" disabled={isMarkingCollab} onClick={() => void onMarkAsCollab()}>
              标记为协作
            </button>
          ) : null}
        </div>
        <div className="editor" ref={editorContainerRef}></div>
        <div className="status">
          <div>{status}</div>
        </div>
      </main>
    </div>
  );
}

const rootEl = document.querySelector("#root");
if (!rootEl) {
  throw new Error("missing #root");
}
createRoot(rootEl).render(<App />);
