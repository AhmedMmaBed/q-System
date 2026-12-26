// The contract between the server and the screens. Dates are ISO strings; days are YYYY-MM-DD.
// Money is a whole number of thousandths of the currency unit (12.5 is 12500).
export type Role = 'owner' | 'admin' | 'staff';
export type CompanyStatus = 'active' | 'grace' | 'expired' | 'stopped';

export type Serving = { code: string; counter: string; staff: string; calledAt: string };
/** How a company's public screens look. */
export type Brand = { color: string | null; logo: string | null };

export type BranchState =
  | ({ blocked: string; org?: string; branch?: string } & Partial<Brand>)
  | (Brand & {
      blocked?: undefined; org: string; branch: string; print: boolean; timezone: string; day: string;
      services: { id: number; name: string; prefix: string; waiting: number; staff: string[]; serving: Serving[] }[];
    });
export type Call = { code: string; prefix: string; service: string; counter: string };
export type NewTicket = { code: string; prefix: string; service: string; ahead: number; createdAt: string; timezone: string };

export type StaffDesk = {
  name: string; counter: string; branch: string; branchKey: string; timezone: string; services: string[];
  current: Call | null;
  waiting: { code: string; prefix: string; service: string; createdAt: string }[];
};

export type Payment = { id: number; amount: number; months: number; method: string; note: string; fromDay: string; toDay: string; createdAt: string };
export type AdminBranch = {
  id: number; name: string; key: string; print: boolean; active: boolean;
  today: { total: number; waiting: number; done: number; noshow: number; wait: number | null };
  services: { id: number; name: string; prefix: string; active: boolean; waiting: number; serving: string[] }[];
};
export type AdminStaff = { id: number; branchId: number; name: string; username: string; counter: string; active: boolean; services: number[]; served: number };
export type AdminData = {
  company: Brand & { name: string; price: number; paidUntil: string; daysLeft: number; status: CompanyStatus; payments: Payment[] };
  currency: string; branches: AdminBranch[]; staff: AdminStaff[];
};

export type OwnerCompany = {
  id: number; name: string; phone: string; price: number; paidUntil: string; timezone: string; active: boolean; status: CompanyStatus;
  adminName: string; username: string; branches: number; staff: number; tickets: number;
};
export type OwnerData = {
  currency: string; graceDays: number; collected: number;
  companies: OwnerCompany[];
  payments: (Payment & { company: string; voided: boolean; latest: boolean })[];
};

export const PAYMENT_METHODS = ['كاش', 'تحويل بنكي', 'رابط دفع', 'شيك'] as const;
export const TIMEZONES = { 'Asia/Kuwait': 'الكويت', 'Asia/Riyadh': 'السعودية', 'Asia/Dubai': 'الإمارات', 'Asia/Qatar': 'قطر', 'Asia/Bahrain': 'البحرين', 'Asia/Muscat': 'عُمان', 'Africa/Cairo': 'مصر', 'Asia/Amman': 'الأردن' } as const;
