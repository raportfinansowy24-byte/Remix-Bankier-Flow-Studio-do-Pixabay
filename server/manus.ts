const MANUS_API_BASE = 'https://api.manus.ai/v2';

type ManusJson = Record<string, unknown>;

function getApiKey(): string | null {
  const key = process.env.MANUS_API_KEY?.trim();
  return key || null;
}

function getHeaders(): Record<string, string> {
  const key = getApiKey();
  if (!key) throw new Error('Brak zmiennej MANUS_API_KEY w konfiguracji Railway.');
  return {
    'Content-Type': 'application/json',
    'x-manus-api-key': key,
  };
}

async function manusFetch(path: string, init?: RequestInit): Promise<ManusJson> {
  const response = await fetch(`${MANUS_API_BASE}${path}`, {
    ...init,
    headers: { ...getHeaders(), ...(init?.headers || {}) },
  });
  const body = (await response.json().catch(() => ({}))) as ManusJson;
  if (!response.ok || body.ok === false) {
    const error = body.error as ManusJson | undefined;
    const message = typeof error?.message === 'string' ? error.message : `Manus API HTTP ${response.status}`;
    throw new Error(message);
  }
  return body;
}

function getConnectorIds(): string[] | undefined {
  const raw = process.env.MANUS_CONNECTOR_IDS?.trim();
  if (!raw) return undefined;
  const ids = raw.split(',').map((value) => value.trim()).filter(Boolean);
  return ids.length > 0 ? ids : undefined;
}

export function isManusConfigured(): boolean {
  return Boolean(getApiKey());
}

export async function createManusTask(content: string): Promise<{ taskId: string; taskUrl?: string }> {
  const message: ManusJson = { content };
  const connectors = getConnectorIds();
  if (connectors) message.connectors = connectors;

  const result = await manusFetch('/task.create', {
    method: 'POST',
    body: JSON.stringify({
      message,
      locale: 'pl',
      interactive_mode: true,
      hide_in_task_list: true,
      share_visibility: 'private',
      title: 'Bankier Stock Studio — Asystent Manus',
    }),
  });

  const taskId = typeof result.task_id === 'string' ? result.task_id : '';
  if (!taskId) throw new Error('Manus API nie zwróciło identyfikatora zadania.');
  return {
    taskId,
    ...(typeof result.task_url === 'string' ? { taskUrl: result.task_url } : {}),
  };
}

export async function sendManusMessage(taskId: string, content: string): Promise<void> {
  await manusFetch('/task.sendMessage', {
    method: 'POST',
    body: JSON.stringify({ task_id: taskId, message: { content } }),
  });
}

export async function getManusTask(taskId: string): Promise<ManusJson> {
  const [detail, messages] = await Promise.all([
    manusFetch(`/task.detail?task_id=${encodeURIComponent(taskId)}`),
    manusFetch(`/task.listMessages?task_id=${encodeURIComponent(taskId)}&order=asc&limit=200`),
  ]);
  const task = (detail.task || {}) as ManusJson;
  const events = Array.isArray(messages.messages) ? messages.messages : [];
  const normalizedMessages = events
    .map((event) => event as ManusJson)
    .filter((event) => event.type === 'user_message' || event.type === 'assistant_message' || event.type === 'error_message')
    .map((event) => {
      const payload = (event[event.type as string] || {}) as ManusJson;
      return {
        id: typeof event.id === 'string' ? event.id : crypto.randomUUID(),
        role: event.type === 'user_message' ? 'user' : event.type === 'error_message' ? 'error' : 'assistant',
        content: typeof payload.content === 'string' ? payload.content : '',
      };
    })
    .filter((message) => message.content);

  return {
    status: typeof task.status === 'string' ? task.status : 'running',
    taskUrl: typeof task.task_url === 'string' ? task.task_url : undefined,
    messages: normalizedMessages,
  };
}
