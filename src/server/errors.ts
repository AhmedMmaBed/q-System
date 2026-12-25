import { z } from 'zod';

/** An error whose message is meant for the person using the screen. */
export class Fail extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function parse<T extends z.ZodType>(schema: T, body: unknown): z.output<T> {
  const r = schema.safeParse(body ?? {});
  if (r.success) return r.data;
  throw new Fail(400, r.error.issues[0]?.message ?? 'طلب غير صحيح');
}

export const line = (label: string, max = 60) =>
  z.string({ error: `اكتب ${label}` }).trim().min(1, `اكتب ${label}`).max(max, `${label} أطول من ${max} حرف`);
export const optionalLine = (max: number) => z.string().trim().max(max, `النص أطول من ${max} حرف`).default('');
export const integer = (label: string, min: number, max: number) => {
  const error = `${label} رقم من ${min} إلى ${max}`;
  return z.union([z.number(), z.string().trim().min(1, error).transform(Number)], { error }).pipe(z.number({ error }).int(error).min(min, error).max(max, error));
};
/** Reads "12.5" as 12500 thousandths. */
export const money = (label: string, min: number) => {
  const error = `اكتب ${label} بشكل صحيح`;
  return z.union([z.number(), z.string().trim().min(1, error).transform(Number)], { error })
    .pipe(z.number({ error }).max(1e6, error)).transform((n) => Math.round(n * 1000)).pipe(z.number().min(min, error));
};
export const username = line('اسم الدخول', 40).transform((s) => s.toLowerCase());
export const newPassword = z.string({ error: 'اكتب كلمة المرور' }).min(8, 'كلمة المرور يجب ألا تقل عن 8 أحرف').max(200, 'كلمة المرور طويلة جداً');
/** Empty means "keep the current password". */
export const maybePassword = z.union([z.literal('').transform(() => undefined), newPassword.optional()], { error: 'كلمة المرور يجب ألا تقل عن 8 أحرف' });
