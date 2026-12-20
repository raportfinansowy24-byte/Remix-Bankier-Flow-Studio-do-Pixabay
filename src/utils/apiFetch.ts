const SESSION_EXPIRED_EVENT = 'bfs:operator-session-expired';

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
  const response = await globalThis.fetch(input, init);
  if (response.status === 401 && isProtectedSameOriginApiUrl(input)) {
    window.dispatchEvent(new CustomEvent(SESSION_EXPIRED_EVENT));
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
