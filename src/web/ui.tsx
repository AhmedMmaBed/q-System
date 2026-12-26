import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { Brand, CompanyStatus, Role } from '../shared/types.ts';
import { api, ApiError } from './api.ts';

const COLORS = ['#0b7285', '#b4325f', '#4d6b1f', '#5b4bb5', '#b3480e', '#1c64b8', '#8a3ea0', '#2b7a53'];
export const color = (prefix: string) => ({ '--c': COLORS[(prefix.charCodeAt(0) - 65) % COLORS.length] }) as CSSProperties;
export const Tag = ({ prefix }: { prefix: string }) => <span className="tag" style={color(prefix)}>{prefix}</span>;
export const Code = ({ children }: { children: string }) => <span className="code">{children}</span>;

export const Money = ({ value, currency }: { value: number; currency: string }) => (
  <><span className="money">{(value / 1000).toLocaleString('en', { minimumFractionDigits: value % 1000 ? 3 : 0 })}</span> {currency}</>
);
/** Shows YYYY-MM-DD, or an ISO time in the viewer's zone, as DD/MM/YYYY. */
export const Day = ({ value }: { value: string }) => (
  <span className="code thin">{value.length === 10 ? value.split('-').reverse().join('/') : new Date(value).toLocaleDateString('en-GB')}</span>
);
export const clock = (iso: string, timeZone: string) => new Date(iso).toLocaleTimeString('ar-u-nu-latn', { timeStyle: 'short', timeZone });
export const STATUS: Record<CompanyStatus, string> = { active: 'سارٍ', grace: 'فترة سماح', expired: 'منتهٍ', stopped: 'موقوف' };
/** The company's own background colour for a public screen. */
export const brandStyle = (b?: Partial<Brand>) => (b?.color ? { '--petrol': b.color } : undefined) as CSSProperties | undefined;
export const Logo = ({ src }: { src?: string | null }) => (src ? <img className="logo" src={src} alt="" /> : null);

export const Offline = ({ show }: { show: boolean }) => show && <div className="offline" role="status">انقطع الاتصال بالسيرفر. جارٍ إعادة المحاولة</div>;

// ---------- toast ----------
let show: (t: { text: string; bad: boolean }) => void = () => {};
export const toast = (text: string, bad = false) => show({ text, bad });
export function Toasts() {
  const [t, set] = useState<{ text: string; bad: boolean }>();
  useEffect(() => { show = set; }, []);
  useEffect(() => { const id = setTimeout(() => set(undefined), 4000); return () => clearTimeout(id); }, [t]);
  return <div id="toast" role="status" className={t ? (t.bad ? 'show bad' : 'show') : ''}>{t?.text}</div>;
}

// ---------- sign-in ----------
const HOME: Record<Role, string> = { owner: '/owner', admin: '/admin', staff: '/staff' };
/** Goes to the role's own page; false when already there. */
export function goHome(role: Role) {
  if (location.pathname === HOME[role]) return false;
  location.replace(HOME[role]);
  return true;
}
export async function logout() { await api('POST', '/api/logout').catch(() => {}); location.replace('/'); }

export function Login({ onDone }: { onDone: () => void }) {
  const [error, setError] = useState('');
  return (
    <form className="login" onSubmit={async (e) => {
      e.preventDefault();
      try {
        const { role } = await api<{ role: Role }>('POST', '/api/login', Object.fromEntries(new FormData(e.currentTarget)));
        if (!goHome(role)) onDone();
      } catch (err) { setError((err as Error).message); }
    }}>
      <h1>تسجيل الدخول</h1>
      <label>اسم الدخول<input name="username" dir="ltr" autoComplete="username" autoCapitalize="none" required /></label>
      <label>كلمة المرور<input name="password" type="password" dir="ltr" autoComplete="current-password" required /></label>
      <p className="error" role="alert">{error}</p>
      <button className="primary">دخول</button>
    </form>
  );
}

export const Bar = ({ title }: { title: string }) => (
  <div className="bar"><h1>{title}</h1><button onClick={logout}>تسجيل الخروج</button></div>
);

/** What a signed-in page shows when its data could not be loaded. */
export function Denied({ error, reload }: { error: ApiError; reload: () => void }) {
  useEffect(() => {
    if (error.status === 403) void api<{ role: Role }>('GET', '/api/session').then((s) => goHome(s.role), reload);
  }, [error, reload]);
  if (error.status === 401) return <Login onDone={reload} />;
  if (error.status === 403) return null;
  return <><Bar title="نظام الدور" /><p className="blocked">{error.message}</p>{error.status !== 402 && <p className="center"><button className="primary" onClick={reload}>إعادة المحاولة</button></p>}</>;
}

// ---------- forms ----------
export function FormDialog({ title, save = 'حفظ', children, onSave, onClose }: {
  title: string; save?: string; children: ReactNode; onSave: (f: FormData) => Promise<unknown>; onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { const d = ref.current!; if (!d.open) d.showModal(); }, []);
  return (
    <dialog className="form" ref={ref} onCancel={(e) => { e.preventDefault(); onClose(); }}>
      <form onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        try { await onSave(new FormData(e.currentTarget)); onClose(); }
        catch (err) { setError((err as Error).message); setBusy(false); }
      }}>
        <h2>{title}</h2>
        {children}
        <p className="error" role="alert">{error}</p>
        <div className="btns"><button className="primary" disabled={busy}>{save}</button><button type="button" className="plain" onClick={onClose}>رجوع</button></div>
      </form>
    </dialog>
  );
}
export const Check = ({ name, label, checked, value }: { name: string; label: string; checked?: boolean; value?: number }) => (
  <label className="check"><input type="checkbox" name={name} value={value} defaultChecked={checked} />{label}</label>
);
export const AccountFields = ({ username, isNew, label }: { username?: string; isNew: boolean; label: string }) => (
  <>
    <label>اسم الدخول<input name="username" dir="ltr" defaultValue={username} autoComplete="off" autoCapitalize="none" required /></label>
    <label>{isNew ? `كلمة مرور ${label} (8 أحرف على الأقل)` : 'كلمة مرور جديدة (اتركها فارغة لعدم التغيير)'}
      <input name="password" type="password" dir="ltr" autoComplete="new-password" minLength={8} required={isNew} /></label>
  </>
);

export function PasswordForm() {
  return (
    <form onSubmit={async (e) => {
      e.preventDefault();
      const form = e.currentTarget;
      try { await api('PUT', '/api/password', Object.fromEntries(new FormData(form))); form.reset(); toast('تم تغيير كلمة المرور'); }
      catch (err) { toast((err as Error).message, true); }
    }}>
      <h2>كلمة المرور</h2>
      <label>الحالية<input type="password" name="current" dir="ltr" autoComplete="current-password" required /></label>
      <label>الجديدة<input type="password" name="password" dir="ltr" autoComplete="new-password" minLength={8} required /></label>
      <button className="primary">تغيير كلمة المرور</button>
    </form>
  );
}

export function Table({ head, empty, children }: { head: string[]; empty: string; children: ReactNode[] }) {
  return (
    <div className="wrap"><table>
      <thead><tr>{head.map((h, i) => <th key={i}>{h}</th>)}</tr></thead>
      <tbody>{children.length ? children : <tr><td colSpan={head.length}>{empty}</td></tr>}</tbody>
    </table></div>
  );
}
export const Stats = ({ items }: { items: [string, ReactNode][] }) => <p className="today">{items.map(([k, v]) => <span key={k}>{k}: <b>{v}</b></span>)}</p>;
