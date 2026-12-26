import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import crypto from 'node:crypto';
import { z } from 'zod';
import { requireRole } from './auth.ts';
import type { Db } from './db.ts';
import { Fail, parse } from './errors.ts';
import { notifyCompany } from './live.ts';
import { branches, companies, companyLogos } from './schema.ts';

const MAX_LOGO = 300_000;

export const logoUrl = (branchKey: string, version: string | null) => version && `/api/logo/${branchKey}?v=${version}`;

/** Contrast ratio of white text on a #rrggbb background (WCAG). */
export function whiteContrast(hex: string) {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 1.05 / (0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05);
}

/** The image's real type from its first bytes. SVG is left out because it can carry scripts. */
function imageType(d: Buffer) {
  if (d.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (d.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'image/jpeg';
  if (d.toString('latin1', 0, 4) === 'RIFF' && d.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
}

const body = z.object({
  color: z.string().regex(/^#[0-9a-f]{6}$/i, 'اختر لوناً صحيحاً').refine((c) => whiteContrast(c) >= 4.5, 'اللون فاتح والكتابة البيضاء لن تظهر عليه. اختر لوناً أغمق').nullable(),
  /** Base64 image; null removes the logo; left out keeps it. */
  logo: z.string().nullable().optional(),
});

export function brandingRoutes(app: FastifyInstance, db: Db) {
  app.put('/api/admin/branding', { preHandler: requireRole(db, 'admin'), bodyLimit: MAX_LOGO * 1.4 + 1000 }, async (req) => {
    const b = parse(body, req.body), companyId = req.user.companyId!;
    const data = b.logo ? Buffer.from(b.logo, 'base64') : undefined;
    const type = data && imageType(data);
    if (data && !type) throw new Fail(400, 'اللوجو يجب أن يكون صورة PNG أو JPG أو WebP');
    if (data && data.length > MAX_LOGO) throw new Fail(400, 'حجم اللوجو كبير. اختر صورة أصغر');
    await db.transaction(async (tx) => {
      const version = data ? crypto.createHash('sha256').update(data).digest('hex').slice(0, 12) : b.logo;
      await tx.update(companies).set({ color: b.color, ...(version !== undefined && { logoVersion: version }) }).where(eq(companies.id, companyId));
      if (data) await tx.insert(companyLogos).values({ companyId, type: type!, data }).onConflictDoUpdate({ target: companyLogos.companyId, set: { type: type!, data } });
      else if (b.logo === null) await tx.delete(companyLogos).where(eq(companyLogos.companyId, companyId));
      await notifyCompany(tx, companyId);
    });
    return {};
  });

  app.get<{ Params: { key: string } }>('/api/logo/:key', async (req, reply) => {
    const [logo] = await db.select({ type: companyLogos.type, data: companyLogos.data }).from(companyLogos)
      .innerJoin(branches, eq(branches.companyId, companyLogos.companyId)).where(eq(branches.key, req.params.key));
    if (!logo) throw new Fail(404, 'غير موجود');
    return reply.header('Cache-Control', 'public, max-age=31536000, immutable').type(logo.type).send(logo.data);
  });
}
