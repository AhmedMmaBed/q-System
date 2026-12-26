import { useEffect, useRef, useState } from 'react';
import type { BranchState, NewTicket } from '../../shared/types.ts';
import { api, branchKey, useLive } from '../api.ts';
import { brandStyle, color, Logo, Offline, toast } from '../ui.tsx';
import './kiosk.css';

function Ticket({ ticket: t, print, org, logo, onClose }: { ticket: NewTicket; org?: string; logo?: string | null; print: boolean; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const close = useRef(onClose);
  useEffect(() => {
    const d = ref.current!;
    if (!d.open) {
      d.showModal();
      // print once the logo is ready, or the paper comes out without it
      if (print) void (d.querySelector('img')?.decode() ?? Promise.resolve()).catch(() => {}).then(() => window.print());
    }
    const id = setTimeout(() => close.current(), 8000);
    return () => clearTimeout(id);
  }, [print]);
  return (
    <dialog className="ticket" ref={ref} style={color(t.prefix)} onCancel={(e) => { e.preventDefault(); onClose(); }}>
      <div className="org"><Logo src={logo} />{org}</div>
      <div className="top">{t.service}</div>
      <div className="num code">{t.code}</div>
      <p className="info">{t.ahead ? `أمامك في الانتظار: ${t.ahead}` : 'أنت التالي'}<br />تابع رقمك على الشاشة</p>
      <p className="when">{new Date(t.createdAt).toLocaleString('ar-u-nu-latn', { dateStyle: 'medium', timeStyle: 'short', timeZone: t.timezone })}</p>
      <button className="primary" onClick={onClose}>تم</button>
    </dialog>
  );
}

export default function Kiosk() {
  const [state, setState] = useState<BranchState>();
  const [ticket, setTicket] = useState<NewTicket>();
  const busy = useRef(false);
  const offline = useLive(branchKey, { onState: setState });
  if (!state) return <Offline show={offline} />;

  const take = async (serviceId: number) => {
    if (busy.current) return;
    busy.current = true;
    try { setTicket(await api<NewTicket>('POST', '/api/tickets', { branch: branchKey, serviceId })); }
    catch (e) { toast((e as Error).message, true); }
    busy.current = false;
  };
  const open = state.blocked === undefined;
  return (
    <div className="kiosk" style={brandStyle(state)}>
      <Offline show={offline} />
      <header><Logo src={state.logo} /><p>{[state.org, state.branch].filter(Boolean).join('، ')}</p>{open && <h1>اختر الخدمة لتأخذ رقمك</h1>}</header>
      {open ? (
        <main id="services">
          {state.services.map((v) => (
            <button key={v.id} className="svc" style={color(v.prefix)} onClick={() => take(v.id)}>
              <i>{v.prefix}</i><span><b>{v.name}</b><small>{v.waiting ? `في الانتظار: ${v.waiting}` : 'لا أحد في الانتظار'}</small></span>
            </button>
          ))}
          {!state.services.length && <p>لا توجد خدمات متاحة الآن. راجع الاستقبال</p>}
        </main>
      ) : <p className="blocked">{state.blocked}</p>}
      {ticket && <Ticket key={ticket.code} ticket={ticket} print={open && state.print} org={state.org} logo={state.logo} onClose={() => setTicket(undefined)} />}
    </div>
  );
}
