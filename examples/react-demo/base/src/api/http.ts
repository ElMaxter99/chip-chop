const BASE = import.meta.env.VITE_API_URL;

async function send<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.status === 204 ? (undefined as T) : ((await response.json()) as T);
}

export const http = {
  get: <T,>(path: string) => send<T>("GET", path),
  post: <T,>(path: string, body: unknown) => send<T>("POST", path, body),
  put: <T,>(path: string, body: unknown) => send<T>("PUT", path, body),
  delete: (path: string) => send<void>("DELETE", path),
};
