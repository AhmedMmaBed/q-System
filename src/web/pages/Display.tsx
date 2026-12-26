import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { BranchState, Call } from '../../shared/types.ts';
import { announcer, enableSound } from '../announce.ts';
import { branchKey, useLive } from '../api.ts';
import { brandStyle, Code, Logo, Offline, Tag } from '../ui.tsx';
import './display.css';

type Open = Extract<BranchState, { blocked?: undefined }>;

function Clock({ timezone }: { timezone?: string }) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => { const id = setInterval(() => setNow(new Date()), 5000); return () => clearInterval(id); }, []);
  return <span id="clock">{now.toLocaleString('ar-u-nu-latn', { weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit', timeZone: timezone })}</span>;
}

/** One line per number being served, or a single line for a service with nobody at the counter. */
function Board({ services }: { services: Open['services'] }) {
  const rows = services.flatMap((v) => {
    const serving = [...v.serving].sort((a, b) => a.counter.localeCompare(b.counter, 'en', { numeric: true }));
    return (serving.length ? serving : [undefined]).map((t, i) => ({ v, t, first: i === 0 }));
  });
  const none = <span className="none">–</span>;
  return (
    <table id="board" style={{ '--rows': Math.max(rows.length, 1) } as CSSProperties}>
      <thead><tr><th>الخدمة</th><th>الموظف</th><th>الرقم الحالي</th><th>الشباك</th><th>الانتظار</th></tr></thead>
      <tbody>{rows.map(({ v, t, first }) => (
        <tr key={v.id + (t?.code ?? '')}>
          <td>{first && <div className="service"><Tag prefix={v.prefix} />{v.name}</div>}</td>
          <td>{t ? t.staff : v.staff.join('، ') || <span className="none">لا يوجد موظف</span>}</td>
          <td className="n">{t ? <Code>{t.code}</Code> : none}</td>
          <td className="w">{t ? t.counter : none}</td>
          <td>{first && v.waiting}</td>
        </tr>
      ))}</tbody>
    </table>
  );
}

/** Before the first announcement the panel shows the most recent number still being served. */
function latest(services: Open['services']): Call | undefined {
  const [t] = services.flatMap((v) => v.serving.map((s) => ({ ...s, service: v.name, prefix: v.prefix }))).sort((a, b) => b.calledAt.localeCompare(a.calledAt));
  return t;
}

export default function Display() {
  const [state, setState] = useState<BranchState>();
  const [called, setCalled] = useState<{ call: Call; n: number; day?: string }>();
  const [sound, setSound] = useState(true);
  const day = useRef<string>(undefined);
  const announce = useMemo(() => announcer((call) => setCalled((c) => ({ call, n: (c?.n ?? 0) + 1, day: day.current }))), []);
  const offline = useLive(branchKey, { onState: (s) => { if (s.blocked === undefined) day.current = s.day; setState(s); }, onCall: announce });

  useEffect(() => {
    window.speechSynthesis?.getVoices();
    void enableSound().then(setSound);
    // keep the TV awake where the browser allows it
    const awake = () => { if (document.visibilityState === 'visible') void navigator.wakeLock?.request('screen').catch(() => {}); };
    awake();
    document.addEventListener('visibilitychange', awake);
    return () => document.removeEventListener('visibilitychange', awake);
  }, []);

  if (!state) return <div className="hall"><Offline show={offline} /></div>;
  const open = state.blocked === undefined;
  const call = open ? (called?.day === state.day ? called.call : latest(state.services)) : undefined;
  return (
    <div className="hall" style={brandStyle(state)}>
      <Offline show={offline} />
      <header><span className="org"><Logo src={state.logo} />{[state.org, state.branch].filter(Boolean).join('، ')}</span><Clock timezone={open ? state.timezone : undefined} /></header>
      <section id="now" key={called?.n ?? 0} className={called ? 'flash' : ''} aria-live="assertive">
        {!open ? <div className="to">{state.blocked}</div>
          : call ? <><div className="lead">الرقم</div><div className="code">{call.code}</div><div className="to">شباك {call.counter}</div><div className="service">{call.service}</div></>
          : <><div className="to">أهلاً بكم</div><div className="service">خذ رقمك من جهاز طلب الخدمة</div></>}
      </section>
      {open && <Board services={state.services} />}
      {!sound && <button id="sound" onClick={() => enableSound().then(setSound)}>تشغيل صوت النداء</button>}
    </div>
  );
}
