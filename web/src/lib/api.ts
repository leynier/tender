// tender's JSON API, as the CLI uses it. On the panel's own port the network is trusted and no
// token is needed; elsewhere (the API port, HTTPS) the API token is kept in this browser.

const TOKEN_KEY = "tender.token";

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function readToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function saveToken(token: string | null) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {}
}

// A link from `tender panel` carries the token in the fragment, which never reaches a server.
const fromLink = new URLSearchParams(location.hash.slice(1)).get("token");
if (fromLink) {
  saveToken(fromLink);
  history.replaceState(null, "", location.pathname);
}

const listeners = new Set<() => void>();
/** Called when the API refuses the token, so the panel can ask for it. */
export const onUnauthorized = (fn: () => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const token = readToken();
  const res = await fetch(`/api${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { message: text };
  }
  if (res.status === 401) {
    for (const fn of listeners) fn();
    throw new ApiError(401, "tender needs the API token");
  }
  if (!res.ok) throw new ApiError(res.status, json.message ?? json.error ?? `HTTP ${res.status}`);
  return json as T;
}

export const machinePath = (name: string, rest = "") => `/machines/${encodeURIComponent(name)}${rest}`;
