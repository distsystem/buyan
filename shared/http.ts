function mergeHeaders(base: HeadersInit | undefined, extra: HeadersInit | undefined): HeadersInit | undefined {
  if (!base) {
    return extra;
  }
  if (!extra) {
    return base;
  }
  return { ...Object.fromEntries(new Headers(base)), ...Object.fromEntries(new Headers(extra)) };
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

