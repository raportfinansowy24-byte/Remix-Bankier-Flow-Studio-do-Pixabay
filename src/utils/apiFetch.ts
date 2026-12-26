const SESSION_EXPIRED_EVENT = 'bfs:operator-session-expired';

// Kept strictly in JS memory (never localStorage/sessionStorage) so operator auth works
// even when a browser blocks cookies inside the cross-site AI Studio preview iframe.
let inMemoryOperatorToken: string | null = null;

export function setOperatorSessionToken(token: string | null): void {
  inMemoryOperatorToken = token && token.trim() ? token.trim() : null;
}

export function getOperatorSessionToken(): string | null {
  return inMemoryOperatorToken;
}

function isSameOriginApiUrl(input: RequestInfo | URL): boolean {
  try {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
        ? input.toString()
        : input.url;
    const resolved = new URL(rawUrl, window.location.origin);
    return (
      resolved.origin === window.location.origin &&
      resolved.pathname.startsWith('/api/')
    );
  } catch {
    return false;
  }
}

function isProtectedSameOriginApiUrl(input: RequestInfo | URL): boolean {
  try {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
        ? input.toString()
        : input.url;
    const resolved = new URL(rawUrl, window.location.origin);
    return (
      resolved.origin === window.location.origin &&
      resolved.pathname.startsWith('/api/') &&
      !resolved.pathname.startsWith('/api/auth/')
    );
  } catch {
    return false;
  }
}

export async function apiFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  let finalInit: RequestInit | undefined = init;

  if (isSameOriginApiUrl(input)) {
    const headers = new Headers(init?.headers);
    if (inMemoryOperatorToken && !headers.has('Authorization')) {
      headers.set('Authorization', `Bearer ${inMemoryOperatorToken}`);
    }
    finalInit = {
      ...init,
      credentials: init?.credentials ?? 'same-origin',
      headers,
    };
  }

  const response = await globalThis.fetch(input, finalInit);
  if (response.status === 401 && isProtectedSameOriginApiUrl(input)) {
    let errorCode: string | null = null;
    try {
      const cloned = response.clone();
      const body = (await cloned.json()) as { code?: unknown } | null;
      if (body && typeof body.code === 'string') {
        errorCode = body.code;
      }
    } catch {
      // Ignore non-JSON 401 bodies
    }
    // Google OAuth errors on /api/notebooklm/export must not sign out the operator panel.
    if (errorCode !== 'TOKEN_MISSING' && errorCode !== 'TOKEN_EXPIRED') {
      inMemoryOperatorToken = null;
      window.dispatchEvent(new CustomEvent(SESSION_EXPIRED_EVENT));
    }
  }
  return response;
}

export function onOperatorSessionExpired(listener: () => void): () => void {
  const handler = () => listener();
  window.addEventListener(SESSION_EXPIRED_EVENT, handler);
  return () => {
    window.removeEventListener(SESSION_EXPIRED_EVENT, handler);
  };
}
