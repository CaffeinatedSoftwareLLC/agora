export class ApiError extends Error {
  status: number;
  code: string;
  /** The error response's JSON body, for errors that carry details (e.g. budget_exhausted's `limit`). */
  body?: unknown;
  constructor(status: number, code: string, body?: unknown) {
    super(code);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

// The session is an httpOnly cookie the browser sends by itself (same-origin requests).
// State-changing requests echo the readable agora_csrf cookie in X-CSRF-Token, which
// the API checks against the session. X-Agora-Session asks login/register/setup to
// set the cookies instead of returning the token in the body.
function readCookie(name: string): string | null {
  if (typeof document === 'undefined') return null;
  for (const part of document.cookie.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

let backgroundDepth = 0;

/**
 * Run requests the UI makes on its own (polling, refreshes on a timer) as background
 * requests. They carry X-Agora-Background, so the server does not count them as
 * activity: the 24 h idle timeout is not reset by a tab left open. Headers are built
 * synchronously when a request starts, so requests started inside `fn` are covered.
 */
export function inBackground<T>(fn: () => Promise<T>): Promise<T> {
  backgroundDepth++;
  try { return fn(); } finally { backgroundDepth--; }
}

/** Headers every API request from the UI carries. */
export function sessionHeaders(method: string): Record<string, string> {
  const headers: Record<string, string> = { 'X-Agora-Session': 'cookie' };
  if (backgroundDepth > 0) headers['X-Agora-Background'] = '1';
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())) {
    const csrf = readCookie('agora_csrf');
    if (csrf) headers['X-CSRF-Token'] = csrf;
  }
  return headers;
}

/** For plain fetch() GETs (file downloads): the session cookie goes along by itself. */
export function getAuthHeaders(): Record<string, string> {
  return sessionHeaders('GET');
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  return (await requestWithHeaders<T>(method, path, body)).data;
}

async function requestWithHeaders<T>(method: string, path: string, body?: unknown): Promise<{ data: T; headers: Headers }> {
  const headers = sessionHeaders(method);
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  const res = await fetch(path, {
    method,
    headers,
    credentials: 'same-origin',
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const gatewayError = res.status === 504
      ? 'The server did not answer in time. Try again.'
      : [502, 503].includes(res.status) ? 'The server is temporarily unavailable. Try again in a few seconds.' : 'unknown_error';
    throw new ApiError(res.status, (typeof data?.error === 'string' && data.error) || gatewayError, data);
  }
  return { data: data as T, headers: res.headers };
}

export const api = {
  get: <T>(path: string) => request<T>('GET', path),
  /** A list page plus the server's `X-Total-Count` (every match, not just this page); null without it. */
  getWithTotal: async <T>(path: string): Promise<{ data: T; total: number | null }> => {
    const { data, headers } = await requestWithHeaders<T>('GET', path);
    const raw = headers?.get?.('X-Total-Count');
    const total = raw === null || raw === undefined || raw === '' ? NaN : Number(raw);
    return { data, total: Number.isSafeInteger(total) && total >= 0 ? total : null };
  },
  post: <T>(path: string, body?: unknown) => request<T>('POST', path, body),
  put: <T>(path: string, body?: unknown) => request<T>('PUT', path, body),
  patch: <T>(path: string, body?: unknown) => request<T>('PATCH', path, body),
  delete: <T>(path: string, body?: unknown) => request<T>('DELETE', path, body),
};

