import { useState } from 'react';
import type { StaffDesk } from '../../shared/types.ts';
import { api, useLive, useLoad } from '../api.ts';
import { Bar, clock, Code, color, Denied, Offline, Tag, toast } from '../ui.tsx';
import './staff.css';

export default function Staff() {
  const { data: d, error, reload } = useLoad<StaffDesk>('/api/desk');
  const offline = useLive(d?.branchKey, { onState: reload });
  const [busy, setBusy] = useState(false);
  if (error && (error.status || !d)) return <Denied error={error} reload={reload} />;
  if (!d) return null;

  const act = async (action: 'next' | 'recall' | 'done' | 'noshow') => {
    setBusy(true);
    try { await api('POST', '/api/desk/' + action); if (action === 'recall') toast('تمت إعادة النداء'); }
    catch (e) { toast((e as Error).message, true); }
    await reload();
    setBusy(false);
  };
  const c = d.current, off = busy || !c;
  return (
    <>
      <Offline show={offline} />
      <Bar title={`${d.name}، ${d.branch}، شباك ${d.counter}`} />
      <main className="desk">
        <section>
          <h2>الرقم الحالي</h2>
          <div id="cur" style={c ? color(c.prefix) : undefined}>
            {c ? <><div className="code">{c.code}</div><p>{c.service}</p></> : <p className="empty">لا يوجد عميل على الشباك</p>}
          </div>
          <div className="acts">
            <button id="next" disabled={busy || !d.waiting.length} onClick={() => act('next')}>نداء التالي</button>
            <button className="plain" disabled={off} onClick={() => act('recall')}>إعادة النداء</button>
            <button className="plain" disabled={off} onClick={() => act('done')}>إنهاء الخدمة</button>
            <button className="plain" disabled={off} onClick={() => act('noshow')}>لم يحضر</button>
          </div>
        </section>
        <section>
          <h2>في الانتظار: {d.waiting.length}</h2>
          <ol>
            {d.waiting.map((t) => <li key={t.code}><Tag prefix={t.prefix} /><Code>{t.code}</Code><span>{t.service}</span><time>{clock(t.createdAt, d.timezone)}</time></li>)}
            {!d.waiting.length && <li>لا يوجد أحد. خدماتك: {d.services.join('، ') || 'لم تُحدد بعد'}</li>}
          </ol>
        </section>
      </main>
    </>
  );
}
