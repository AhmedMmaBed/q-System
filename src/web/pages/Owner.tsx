import { useState } from 'react';
import { PAYMENT_METHODS, TIMEZONES, type OwnerCompany, type OwnerData } from '../../shared/types.ts';
import { api, useLoad } from '../api.ts';
import { AccountFields, Bar, Check, Day, Denied, FormDialog, Money, PasswordForm, Stats, STATUS, Table, toast } from '../ui.tsx';
import './owner.css';

type Payment = OwnerData['payments'][number];
type Dialog = { kind: 'company'; item?: OwnerCompany } | { kind: 'pay'; item: OwnerCompany } | { kind: 'void'; item: Payment };

export default function Owner() {
  const { data: d, error, reload } = useLoad<OwnerData>('/api/owner');
  const [dialog, setDialog] = useState<Dialog>();
  if (error && (error.status || !d)) return <Denied error={error} reload={reload} />;
  if (!d) return null;

  const cur = d.currency, onClose = () => setDialog(undefined);
  const send = async (method: 'POST' | 'PUT', path: string, body: object, done: string) => {
    await api(method, '/api/owner/' + path, body);
    toast(done);
    await reload();
  };
  return (
    <>
      <Bar title="الإدارة الرئيسية" />
      <main className="manage owner">
        <Stats items={[
          ['الشركات', d.companies.length],
          ['اشتراكات منتهية', d.companies.filter((c) => c.status === 'grace' || c.status === 'expired').length],
          ['المحصّل هذا الشهر', <Money value={d.collected} currency={cur} />],
        ]} />
        <section>
          <div className="head"><h2>الشركات</h2><button className="primary" onClick={() => setDialog({ kind: 'company' })}>إضافة شركة</button></div>
          <Table head={['الشركة', 'الفروع', 'الموظفون', 'أرقام اليوم', 'الاشتراك الشهري', 'مدفوع حتى', 'الحالة', '']} empty="لا توجد شركات. أضف أول شركة وحساب مديرها">
            {d.companies.map((c) => (
              <tr key={c.id} className={c.active ? '' : 'off'}>
                <td>{c.name}</td><td>{c.branches}</td><td>{c.staff}</td><td>{c.tickets}</td><td><Money value={c.price} currency={cur} /></td>
                <td><Day value={c.paidUntil} /></td><td className={'status-' + c.status}>{STATUS[c.status]}</td>
                <td className="row"><button className="plain" onClick={() => setDialog({ kind: 'pay', item: c })}>تسجيل دفعة</button>
                  <button className="plain" onClick={() => setDialog({ kind: 'company', item: c })}>تعديل</button></td>
              </tr>
            ))}
          </Table>
        </section>
        <section>
          <div className="head"><h2>الدفعات</h2></div>
          <Table head={['التاريخ', 'الشركة', 'المبلغ', 'الطريقة', 'الفترة', 'ملاحظة', '']} empty="لا توجد دفعات. سجّل أول دفعة من جدول الشركات">
            {d.payments.map((p) => (
              <tr key={p.id} className={p.voided ? 'void' : ''}>
                <td><Day value={p.createdAt} /></td><td>{p.company}</td><td><Money value={p.amount} currency={cur} /></td><td>{p.method}</td>
                <td>من <Day value={p.fromDay} /> إلى <Day value={p.toDay} /></td><td className="svcs">{p.note}</td>
                <td>{p.latest && <button className="plain" onClick={() => setDialog({ kind: 'void', item: p })}>إلغاء الدفعة</button>}</td>
              </tr>
            ))}
          </Table>
        </section>
        <div className="set">
          <form onSubmit={async (e) => {
            e.preventDefault();
            try { await send('PUT', 'settings', Object.fromEntries(new FormData(e.currentTarget)), 'تم حفظ الإعدادات'); }
            catch (err) { toast((err as Error).message, true); }
          }}>
            <h2>الإعدادات</h2>
            <label>العملة<input name="currency" defaultValue={cur} required /></label>
            <label>أيام السماح بعد انتهاء الاشتراك<input name="graceDays" type="number" min="0" max="60" defaultValue={d.graceDays} required /></label>
            <button className="primary">حفظ الإعدادات</button>
          </form>
          <PasswordForm />
        </div>
      </main>
      {dialog?.kind === 'company' && <CompanyForm item={dialog.item} onClose={onClose}
        save={(body) => send(dialog.item ? 'PUT' : 'POST', 'companies' + (dialog.item ? '/' + dialog.item.id : ''), body, 'تم الحفظ')} />}
      {dialog?.kind === 'pay' && <PaymentForm item={dialog.item} currency={cur} onClose={onClose}
        save={(body) => send('POST', `companies/${dialog.item.id}/payments`, body, 'تم تسجيل الدفعة')} />}
      {dialog?.kind === 'void' && (
        <FormDialog title={'إلغاء دفعة ' + dialog.item.company} save="إلغاء الدفعة" onClose={onClose}
          onSave={() => send('POST', `payments/${dialog.item.id}/void`, {}, 'تم إلغاء الدفعة')}>
          <p>المبلغ <Money value={dialog.item.amount} currency={cur} />. سيرجع تاريخ الاشتراك كما كان قبل هذه الدفعة.</p>
        </FormDialog>
      )}
    </>
  );
}

type Save = { save: (body: object) => Promise<void>; onClose: () => void };

function CompanyForm({ item: c, save, onClose }: Save & { item?: OwnerCompany }) {
  return (
    <FormDialog title={c ? 'تعديل شركة' : 'إضافة شركة'} onClose={onClose} onSave={(f) => save({ ...Object.fromEntries(f), active: !c || f.has('active') })}>
      <label>اسم الشركة<input name="name" defaultValue={c?.name} required /></label>
      <div className="two">
        <label>الدولة<select name="timezone" defaultValue={c?.timezone}>{Object.entries(TIMEZONES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
        <label>الهاتف<input name="phone" type="tel" dir="ltr" defaultValue={c?.phone} /></label>
      </div>
      {!c && <label>اسم الفرع الأول<input name="branch" defaultValue="الفرع الرئيسي" required /></label>}
      <div className="two">
        <label>الاشتراك الشهري<input name="price" type="number" min="0" step="0.001" defaultValue={c && c.price / 1000} required /></label>
        {!c && <label>أيام التجربة المجانية<input name="trial" type="number" min="0" max="365" defaultValue={14} required /></label>}
      </div>
      <label>اسم المدير<input name="adminName" defaultValue={c?.adminName} required /></label>
      <AccountFields username={c?.username} isNew={!c} label="المدير" />
      {c && <Check name="active" label="حساب الشركة يعمل" checked={c.active} />}
    </FormDialog>
  );
}

function PaymentForm({ item: c, currency, save, onClose }: Save & { item: OwnerCompany; currency: string }) {
  const [months, setMonths] = useState('1');
  const [amount, setAmount] = useState(c.price ? String(c.price / 1000) : '');
  return (
    <FormDialog title={'تسجيل دفعة من ' + c.name} save="تسجيل الدفعة" onClose={onClose} onSave={(f) => save(Object.fromEntries(f))}>
      <div className="two">
        <label>عدد الشهور<input name="months" type="number" min="1" max="36" value={months} required
          onChange={(e) => { setMonths(e.target.value); if (c.price) setAmount(String((c.price * Number(e.target.value)) / 1000)); }} /></label>
        <label>المبلغ ({currency})<input name="amount" type="number" min="0.001" step="0.001" value={amount} onChange={(e) => setAmount(e.target.value)} required /></label>
      </div>
      <label>طريقة الدفع<select name="method">{PAYMENT_METHODS.map((m) => <option key={m}>{m}</option>)}</select></label>
      <label>ملاحظة<input name="note" maxLength={200} /></label>
    </FormDialog>
  );
}
