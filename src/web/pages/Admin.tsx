import { useState } from 'react';
import type { AdminBranch, AdminData, AdminStaff } from '../../shared/types.ts';
import { api, useLive, useLoad } from '../api.ts';
import { shrink } from '../image.ts';
import { AccountFields, Bar, Check, Code, Day, Denied, FormDialog, Logo, Money, Offline, PasswordForm, Stats, STATUS, Table, Tag, toast } from '../ui.tsx';
import './admin.css';

type Service = AdminBranch['services'][number];
type Dialog = { kind: 'branch'; item?: AdminBranch } | { kind: 'staff'; item?: AdminStaff } | { kind: 'service'; item?: Service };

export default function Admin() {
  const { data: d, error, reload } = useLoad<AdminData>('/api/admin');
  const offline = useLive(d ? null : undefined, { onState: reload });
  const [picked, setPicked] = useState<number>();
  const [dialog, setDialog] = useState<Dialog>();
  if (error && (error.status || !d)) return <Denied error={error} reload={reload} />;
  if (!d) return null;

  const branch = d.branches.find((b) => b.id === picked) ?? d.branches[0]!;
  const staff = d.staff.filter((s) => s.branchId === branch.id), t = branch.today, c = d.company;
  const save = (kind: string, id: number | undefined) => async (body: object) => {
    await api(id ? 'PUT' : 'POST', `/api/admin/${kind}${id ? '/' + id : ''}`, body);
    toast('تم الحفظ');
    await reload();
  };
  const props = { data: d, branch, onClose: () => setDialog(undefined) };
  return (
    <>
      <Offline show={offline} />
      <Bar title={c.name} />
      <main className="manage">
        <Notice company={c} />
        <section>
          <div className="head"><h2>الفروع</h2><button className="primary" onClick={() => setDialog({ kind: 'branch' })}>إضافة فرع</button></div>
          <div id="branches">{d.branches.map((b) => (
            <button key={b.id} className="plain" aria-pressed={b === branch} onClick={() => setPicked(b.id)}>{b.name}{!b.active && ' (موقوف)'}</button>
          ))}</div>
          <div className="links">
            <a href={'/kiosk?b=' + branch.key} target="_blank">جهاز طلب الخدمة</a>
            <a href={'/display?b=' + branch.key} target="_blank">الشاشة الكبيرة</a>
            <button className="plain" onClick={() => setDialog({ kind: 'branch', item: branch })}>تعديل {branch.name}</button>
          </div>
        </section>
        <Stats items={[['الأرقام اليوم', t.total], ['في الانتظار', t.waiting], ['تمت خدمتهم', t.done], ['لم يحضروا', t.noshow], ['متوسط الانتظار بالدقائق', t.wait ?? '–']]} />
        <section>
          <div className="head"><h2>الموظفون</h2><button className="primary" onClick={() => setDialog({ kind: 'staff' })}>إضافة موظف</button></div>
          <Table head={['الاسم', 'الشباك', 'الخدمات', 'خدم اليوم', 'الحالة', '']}
            empty={branch.services.length ? 'لا يوجد موظفون في هذا الفرع. أضف أول موظف وحدد شباكه وخدماته' : 'أضف خدمات الفرع أولاً، ثم أضف الموظفين'}>
            {staff.map((s) => (
              <tr key={s.id} className={s.active ? '' : 'off'}>
                <td>{s.name}</td><td>{s.counter}</td>
                <td className="svcs">{branch.services.filter((v) => s.services.includes(v.id)).map((v) => v.name).join('، ') || '–'}</td>
                <td>{s.served}</td><td>{s.active ? 'يعمل' : 'موقوف'}</td>
                <td><button className="plain" onClick={() => setDialog({ kind: 'staff', item: s })}>تعديل</button></td>
              </tr>
            ))}
          </Table>
        </section>
        <section>
          <div className="head"><h2>الخدمات</h2><button className="primary" onClick={() => setDialog({ kind: 'service' })}>إضافة خدمة</button></div>
          <Table head={['الخدمة', 'الانتظار', 'الرقم الحالي', 'الحالة', '']} empty="لا توجد خدمات في هذا الفرع. أضف أول خدمة">
            {branch.services.map((v) => (
              <tr key={v.id} className={v.active ? '' : 'off'}>
                <td><Tag prefix={v.prefix} />{v.name}</td><td>{v.waiting}</td>
                <td>{v.serving.length ? v.serving.map((x, i) => <span key={x}>{i > 0 && '، '}<Code>{x}</Code></span>) : '–'}</td>
                <td>{v.active ? 'متاحة' : 'موقوفة'}</td>
                <td><button className="plain" onClick={() => setDialog({ kind: 'service', item: v })}>تعديل</button></td>
              </tr>
            ))}
          </Table>
        </section>
        <section>
          <div className="head"><h2>الاشتراك</h2></div>
          <p className="sub">الحالة: <b className={'status-' + c.status}>{STATUS[c.status]}</b>، حتى <Day value={c.paidUntil} />، الاشتراك الشهري <Money value={c.price} currency={d.currency} /></p>
          <Table head={['تاريخ الدفع', 'المبلغ', 'الطريقة', 'الفترة']} empty="لا توجد دفعات مسجلة">
            {c.payments.map((p) => (
              <tr key={p.id}><td><Day value={p.createdAt} /></td><td><Money value={p.amount} currency={d.currency} /></td><td>{p.method}</td>
                <td>من <Day value={p.fromDay} /> إلى <Day value={p.toDay} /></td></tr>
            ))}
          </Table>
        </section>
        <div className="set"><BrandForm key={(c.color ?? '') + c.logo} company={c} reload={reload} /><PasswordForm /></div>
      </main>
      {dialog?.kind === 'branch' && <BranchForm {...props} item={dialog.item} save={save('branches', dialog.item?.id)} />}
      {dialog?.kind === 'staff' && <StaffForm {...props} item={dialog.item} save={save('staff', dialog.item?.id)} />}
      {dialog?.kind === 'service' && <ServiceForm {...props} item={dialog.item} save={save('services', dialog.item?.id)} />}
    </>
  );
}

const STANDARD = '#073b46';

function BrandForm({ company: c, reload }: { company: AdminData['company']; reload: () => Promise<void> }) {
  return (
    <form onSubmit={async (e) => {
      e.preventDefault();
      const f = new FormData(e.currentTarget), file = f.get('logo') as File, color = String(f.get('color'));
      try {
        const logo = f.has('removeLogo') ? null : file.size ? await shrink(file) : undefined;
        await api('PUT', '/api/admin/branding', { color: color === STANDARD ? null : color, logo });
        toast('تم حفظ شكل الشاشات');
        await reload();
      } catch (err) { toast((err as Error).message, true); }
    }}>
      <h2>شكل الشاشات</h2>
      <Logo src={c.logo} />
      <label>لوجو الشركة<input name="logo" type="file" accept="image/png,image/jpeg,image/webp" /></label>
      {c.logo && <Check name="removeLogo" label="حذف اللوجو" />}
      <label>لون الشاشات<input name="color" type="color" defaultValue={c.color ?? STANDARD} /></label>
      <button className="primary">حفظ شكل الشاشات</button>
    </form>
  );
}

function Notice({ company: c }: { company: AdminData['company'] }) {
  if (c.status === 'active' && c.daysLeft > 7) return null;
  return (
    <p className="notice">
      {c.status === 'stopped' ? 'حساب الشركة موقوف. تواصل مع الإدارة الرئيسية'
        : c.status === 'expired' ? 'انتهى الاشتراك وتوقفت الشاشات. ادفع الاشتراك لتعمل مرة أخرى'
        : c.status === 'grace' ? 'انتهى الاشتراك. الشاشات تعمل الآن في فترة السماح فقط'
        : <>ينتهي الاشتراك في <Day value={c.paidUntil} />. جدده قبلها حتى لا تتوقف الشاشات</>}
    </p>
  );
}

type FormProps<T> = { data: AdminData; branch: AdminBranch; item?: T; save: (body: object) => Promise<void>; onClose: () => void };

function BranchForm({ item: b, save, onClose }: FormProps<AdminBranch>) {
  return (
    <FormDialog title={b ? 'تعديل فرع' : 'إضافة فرع'} onClose={onClose}
      onSave={(f) => save({ name: f.get('name'), print: !b || f.has('print'), active: !b || f.has('active') })}>
      <label>اسم الفرع<input name="name" defaultValue={b?.name} required /></label>
      {b && <><Check name="print" label="طباعة الرقم من جهاز طلب الخدمة" checked={b.print} /><Check name="active" label="الفرع يعمل" checked={b.active} /></>}
    </FormDialog>
  );
}

function StaffForm({ data, branch, item: s, save, onClose }: FormProps<AdminStaff>) {
  const [branchId, setBranchId] = useState(branch.id);
  const services = data.branches.find((b) => b.id === branchId)!.services.filter((v) => v.active || s?.services.includes(v.id));
  return (
    <FormDialog title={s ? 'تعديل موظف' : 'إضافة موظف'} onClose={onClose}
      onSave={(f) => save({ ...Object.fromEntries(f), services: f.getAll('services').map(Number), active: !s || f.has('active') })}>
      <label>اسم الموظف<input name="name" defaultValue={s?.name} required /></label>
      <div className="two">
        <label>الفرع<select name="branchId" value={branchId} onChange={(e) => setBranchId(Number(e.target.value))}>{data.branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></label>
        <label>رقم الشباك<input name="counter" defaultValue={s?.counter} required /></label>
      </div>
      <AccountFields username={s?.username} isNew={!s} label="الموظف" />
      <fieldset><legend>الخدمات المسؤول عنها</legend>
        {services.map((v) => <Check key={v.id} name="services" value={v.id} label={v.name} checked={s?.services.includes(v.id)} />)}
        {!services.length && <p className="hint">لا توجد خدمات في هذا الفرع</p>}
      </fieldset>
      {s && <Check name="active" label="الموظف يعمل حالياً" checked={s.active} />}
    </FormDialog>
  );
}

function ServiceForm({ branch, item: v, save, onClose }: FormProps<Service>) {
  const [branchId] = useState(branch.id);
  return (
    <FormDialog title={v ? 'تعديل خدمة' : 'إضافة خدمة'} onClose={onClose}
      onSave={(f) => save({ branchId, name: f.get('name'), prefix: f.get('prefix'), active: !v || f.has('active') })}>
      <label>اسم الخدمة<input name="name" defaultValue={v?.name} required /></label>
      <label>رمز الخدمة، حرف إنجليزي يسبق الرقم<input name="prefix" dir="ltr" maxLength={1} defaultValue={v?.prefix} required /></label>
      {v && <Check name="active" label="الخدمة متاحة للعملاء" checked={v.active} />}
    </FormDialog>
  );
}
