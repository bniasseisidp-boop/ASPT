const API_ROOT = '/api/v1';
let csrfToken = '';
let csrfInitialization: Promise<void> | null = null;

export class ApiError extends Error {
  readonly status: number;

  constructor(
    message: string,
    status: number,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

export function initializeCsrf(): Promise<void> {
  if (!csrfInitialization) {
    csrfInitialization = (async () => {
      const response = await fetch(`${API_ROOT}/auth/csrf`, {
        credentials: 'include',
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) {
        csrfInitialization = null;
        throw new ApiError('Impossible de préparer la connexion sécurisée.', response.status);
      }
      const result: { csrfToken: string } = await response.json();
      csrfToken = result.csrfToken;
    })().catch((error: unknown) => {
      csrfInitialization = null;
      throw error;
    });
  }
  return csrfInitialization;
}

export async function api<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const method = (options.method ?? 'GET').toUpperCase();
  async function sendRequest(): Promise<Response> {
    const headers = new Headers(options.headers);
    headers.set('Accept', 'application/json');
    if (options.body !== undefined) headers.set('Content-Type', 'application/json');
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
      if (!csrfToken) await initializeCsrf();
      headers.set('X-CSRF-Token', csrfToken);
    }
    return fetch(`${API_ROOT}${path}`, {
      ...options,
      method,
      headers,
      credentials: 'include',
    });
  }

  let response = await sendRequest();
  if (response.status === 401) {
    const firstBody = await response.clone().json().catch(() => undefined) as { message?: string } | undefined;
    if (/jeton|sécurité|csrf|session/i.test(firstBody?.message ?? '')) {
      csrfToken = '';
      csrfInitialization = null;
      await initializeCsrf();
      response = await sendRequest();
    }
  }
  const contentType = response.headers.get('content-type') ?? '';
  const result: unknown = contentType.includes('application/json')
    ? await response.json()
    : await response.text();
  if (!response.ok) {
    const body = typeof result === 'object' && result !== null
      ? result as { message?: string | string[] }
      : undefined;
    if (response.status >= 500) {
      throw new ApiError('Le service est temporairement indisponible. Réessayez dans un instant.', response.status);
    }
    const message = Array.isArray(body?.message)
      ? body.message.join(' ')
      : body?.message || 'La requête a échoué.';
    throw new ApiError(message, response.status);
  }
  return result as T;
}
