import { useCallback, useEffect, useRef, useState } from 'react';
import type { BranchState, Call } from '../shared/types.ts';

export class ApiError extends Error {
  status: number;
  constructor(message: string, status = 0) { super(message); this.status = status; }
}

export async function api<T = unknown>(method: 'GET' | 'POST' | 'PUT', url: string, body?: object): Promise<T> {
  let r: Response;
  try {
    r = await fetch(url, { method, ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
  } catch { throw new ApiError('لا يوجد اتصال بالسيرفر. تأكد من الشبكة'); }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError(data.error || 'حدث خطأ. حاول مرة أخرى', r.status);
  return data;
}

/** Loads a URL. Answers that arrive after a newer request started are ignored. */
export function useLoad<T>(url: string) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<ApiError>();
  const latest = useRef(0);
  const reload = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const d = await api<T>('GET', url);
      if (mine === latest.current) { setData(d); setError(undefined); }
    } catch (e) { if (mine === latest.current) setError(e as ApiError); }
  }, [url]);
  useEffect(() => { void reload(); }, [reload]);
  return { data, error, reload };
}

type Handlers = { onState: (s: BranchState) => void; onCall?: (c: Call) => void };
/** Subscribes to a branch by its public key, or to the signed-in admin's company with `null`. Pass undefined to wait. */
export function useLive(key: string | null | undefined, handlers: Handlers) {
  const [offline, setOffline] = useState(false);
  const h = useRef(handlers);
  useEffect(() => { h.current = handlers; });
  useEffect(() => {
    if (key === undefined) return;
    let es: EventSource, retry: ReturnType<typeof setTimeout>;
    const open = () => {
      es = new EventSource('/api/events' + (key === null ? '' : '?b=' + encodeURIComponent(key)));
      es.addEventListener('state', (e) => h.current.onState(JSON.parse(e.data)));
      es.addEventListener('call', (e) => h.current.onCall?.(JSON.parse(e.data)));
      es.onopen = () => setOffline(false);
      es.onerror = () => {
        setOffline(true);
        if (es.readyState === EventSource.CLOSED) retry = setTimeout(open, 5000); // the browser gave up, so keep trying ourselves
      };
    };
    open();
    return () => { es.close(); clearTimeout(retry); };
  }, [key]);
  return offline;
}

export const branchKey = new URLSearchParams(location.search).get('b') || 'none';
