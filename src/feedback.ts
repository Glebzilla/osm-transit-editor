/** URL HTTPS-триггера функции обратной связи в Яндекс Облаке. Пока пусто — форма работает в режиме скачивания отчёта. */
export const FEEDBACK_ENDPOINT = '';

export interface FeedbackFilePayload {
  name: string;
  type: string;
  size: number;
  dataBase64: string;
}

export interface FeedbackPayload {
  topic: string;
  what: string;
  happened: string;
  contact: string;
  website: string;
  context: Record<string, unknown>;
  file: FeedbackFilePayload | null;
}

export async function submitFeedback(endpoint: string, payload: FeedbackPayload): Promise<void> {
  if (!endpoint) throw new Error('ENDPOINT_NOT_CONFIGURED');
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 30000);
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error('HTTP ' + response.status + (text ? ': ' + text.slice(0, 200) : ''));
    }
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error('Сервер не ответил за 30 секунд');
    }
    throw error;
  } finally {
    window.clearTimeout(timer);
  }
}

export function downloadFeedbackReport(payload: FeedbackPayload): void {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'feedback-' + stamp + '.json';
  a.click();
  URL.revokeObjectURL(url);
}
