function mergeHeaders(base: Record<string, string>, extra: HeadersInit | undefined): HeadersInit {
  return extra ? { ...base, ...Object.fromEntries(new Headers(extra)) } : base;
}

export async function fetchText(url: string, init: RequestInit = {}): Promise<string> {
  const res = await fetch(url, init);
  const text = await res.text();
  if (!res.ok) {
    throw new Error(text || `HTTP ${res.status}`);
  }
  return text;
}

export async function fetchJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  const headers = mergeHeaders({ accept: "application/json" }, init.headers);
  const res = await fetch(url, { ...init, headers });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(text || `HTTP ${res.status}`);
  }
  return (text ? JSON.parse(text) : null) as T;
}

export async function postJson<T>(url: string, body: unknown, init: RequestInit = {}): Promise<T> {
  const headers = mergeHeaders(
    { "content-type": "application/json", accept: "application/json" },
    init.headers,
  );
  return fetchJson<T>(url, { ...init, method: "POST", headers, body: JSON.stringify(body) });
}

