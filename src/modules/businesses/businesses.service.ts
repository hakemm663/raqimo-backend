import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { NotificationsService } from '../notifications/notifications.service';
import { LifecycleService } from '../lifecycle/lifecycle.service';
import { loadEnv } from '../../config/env';
import {
  CreateBusinessDto,
  LOGO_CONTENT_TYPES,
  LogoCompleteDto,
  LogoUploadUrlDto,
  UpdateBusinessDto,
} from './businesses.dto';
import { myBusinesses } from './business-read';
import { dbError } from '../../common/db/db-error';
import { runInBackground } from '../../common/background';

const LOGO_BUCKET = 'business-logos';
const EXT_BY_TYPE: Record<(typeof LOGO_CONTENT_TYPES)[number], string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
};

const toRow = (d: Partial<CreateBusinessDto>) => {
  const r: Record<string, unknown> = {};
  if (d.name !== undefined) r.name = d.name;
  if (d.nameAr !== undefined) r.name_ar = d.nameAr;
  if (d.ownerName !== undefined) r.owner_name = d.ownerName;
  if (d.ownerNameAr !== undefined) r.owner_name_ar = d.ownerNameAr;
  if (d.taxNumber !== undefined) r.tax_number = d.taxNumber;
  if (d.commercialRegister !== undefined) r.commercial_register = d.commercialRegister;
  if (d.phone !== undefined) r.phone = d.phone;
  if (d.email !== undefined) r.email = d.email;
  if (d.address !== undefined) r.address = d.address;
  if (d.defaultCurrency !== undefined) r.default_currency = d.defaultCurrency;
  if (d.defaultVatRate !== undefined) r.default_vat_rate = d.defaultVatRate;
  if (d.bankName !== undefined) r.bank_name = d.bankName;
  if (d.bankAccountNumber !== undefined) r.bank_account_number = d.bankAccountNumber;
  if (d.bankIban !== undefined) r.bank_iban = d.bankIban;
  if (d.instapayHandle !== undefined) r.instapay_handle = d.instapayHandle;
  if (d.walletNumber !== undefined) r.wallet_number = d.walletNumber;
  if (d.receiptFooter !== undefined) r.receipt_footer = d.receiptFooter.trim() || null;
  return r;
};

/** The company's own banking and registration data: for the owner, managers, accountant and viewer. */
const PRIVATE_COLUMNS = ['bank_name', 'bank_account_number', 'bank_iban', 'bank_details', 'iban', 'commercial_register', 'eta_taxpayer_id', 'eta_branch_id', 'eta_activity_code'];
const SEES_PRIVATE = ['owner', 'admin', 'accountant', 'viewer'];

/** What a member may read of the business. An unknown role gets the least. */
export function forRole<T extends Record<string, unknown>>(business: T, role: string | undefined): T {
  if (role && SEES_PRIVATE.includes(role)) return business;
  return Object.fromEntries(Object.entries(business).map(([k, v]) => [k, PRIVATE_COLUMNS.includes(k) ? null : v])) as T;
}

@Injectable()
export class BusinessesService {
  private readonly env = loadEnv();
  constructor(
    private readonly supabase: SupabaseService,
    private readonly notifications: NotificationsService,
    private readonly lifecycle: LifecycleService,
  ) {}

  /** Only the businesses this user is a member of — enforced by RLS. */
  async listMine(token: string, userId: string) {
    const db = this.supabase.forUser(token);
    const [rows, { data: mine, error: mErr }] = await Promise.all([
      myBusinesses(db),
      db.from('business_members').select('business_id, role').eq('user_id', userId),
    ]);
    if (mErr) throw dbError(mErr);
    const roles = new Map(((mine ?? []) as { business_id: string; role: string }[]).map((m) => [m.business_id, m.role]));
    return rows.map((b: any) => forRole(b, b.owner_id === userId ? 'owner' : roles.get(b.id)));
  }

  async findOne(token: string, userId: string, id: string) {
    const found = (await this.listMine(token, userId)).find((b: any) => b.id === id);
    if (!found) throw new NotFoundException('Business not found.');
    return found;
  }

  async create(token: string, userId: string, dto: CreateBusinessDto) {
    const db = this.supabase.forUser(token);
    // C5: an invited employee (member of a team, owner of nothing) must never get a business auto-created
    // for them on first sign-in — that sent them to the OWNER set-up wizard of an empty "My Business".
    const { data: memberships, error: mErr } = await db.from('business_members').select('business_id, role').eq('user_id', userId);
    if (mErr) throw dbError(mErr);
    const rows = (memberships ?? []) as { business_id: string; role: string }[];
    if (rows.length && !rows.some((m) => m.role === 'owner')) {
      throw new ConflictException({
        error: 'invited_member', businessId: rows[0].business_id,
        message: 'You are already a member of a team on Raqimo. Open your team\'s workspace, or sign up with another e-mail to start your own business.',
      });
    }
    const { data, error } = await db
      .from('businesses')
      .insert({ ...toRow(dto), owner_id: userId })
      .select('id')
      .single();
    if (error) throw dbError(error);

    // Welcome + onboarding-health nudge (best-effort, never blocks creation).
    runInBackground('businesses.welcome', async () => {
      try {
        const health = await this.notifications.accountHealth(token, (data as any).id);
        await this.notifications.notifyAccountCreated({
          userId, businessId: (data as any).id, percent: health.percent, missingCount: health.missing.length,
        });
      } catch { /* non-fatal */ }
    });

    // "Welcome — your free trial started" email right away (the trial row is created by
    // trigger on insert). Awaited, but capped: serverless may stop work after the response,
    // and a slow mail provider must never block sign-up. The daily job retries any miss.
    await Promise.race([
      this.lifecycle.sendWelcomes({ businessId: (data as any).id }).catch(() => 0),
      new Promise((r) => setTimeout(r, 6000)),
    ]);

    return this.findOne(token, userId, (data as any).id); // the owner is enrolled as a member by database trigger
  }

  async update(token: string, userId: string, id: string, dto: UpdateBusinessDto) {
    const db = this.supabase.forUser(token);
    const { data, error } = await db.from('businesses').update(toRow(dto)).eq('id', id).select('id').maybeSingle();
    if (error) throw dbError(error);
    if (!data) throw new NotFoundException('Business not found, or you are not an admin of it.');
    return this.findOne(token, userId, id);
  }

  async members(token: string, id: string) {
    const db = this.supabase.forUser(token);
    const { data, error } = await db.from('business_members').select('user_id, role, created_at').eq('business_id', id);
    if (error) throw dbError(error);
    return data;
  }

  // ── Logo ───────────────────────────────────────────────────────────────────

  /** Throw 403 unless the caller is an owner/admin of the business. Storage RLS
   * enforces this again at upload time; this is for a clean early error. */
  private async assertLogoAdmin(token: string, userId: string, businessId: string) {
    const { data, error } = await this.supabase
      .forUser(token)
      .from('business_members')
      .select('role')
      .eq('business_id', businessId)
      .eq('user_id', userId)
      .maybeSingle();
    if (error) throw dbError(error);
    const role = (data as any)?.role;
    if (role !== 'owner' && role !== 'admin') {
      throw new ForbiddenException('Only an owner or admin can change the business logo.');
    }
  }

  /** Public served URL for a stored logo object. */
  private logoPublicUrl(storagePath: string): string {
    return `${this.env.SUPABASE_URL.replace(/\/$/, '')}/storage/v1/object/public/${LOGO_BUCKET}/${storagePath}`;
  }

  /**
   * Mint a short-lived signed PUT URL the web uploads the logo straight to.
   * The object path is prefixed with the business id, which the bucket's RLS
   * policy checks — the caller can only ever write into their own business's
   * folder.
   */
  async logoUploadUrl(token: string, userId: string, businessId: string, dto: LogoUploadUrlDto) {
    await this.assertLogoAdmin(token, userId, businessId);
    const ext = EXT_BY_TYPE[dto.contentType];
    const storagePath = `${businessId}/logo-${Date.now()}.${ext}`;

    const { data, error } = await this.supabase
      .forUser(token)
      .storage.from(LOGO_BUCKET)
      .createSignedUploadUrl(storagePath);
    if (error || !data) {
      throw new BadRequestException(`Could not create upload URL: ${error?.message ?? 'unknown error'}`);
    }
    return { signedUrl: data.signedUrl, storagePath };
  }

  /**
   * After a successful upload, persist the logo on the business and return the
   * served URL. Validates that the path belongs to this business so a caller
   * cannot point their record at someone else's object.
   */
  async logoComplete(token: string, userId: string, businessId: string, dto: LogoCompleteDto) {
    await this.assertLogoAdmin(token, userId, businessId);
    if (!dto.storagePath.startsWith(`${businessId}/`)) {
      throw new BadRequestException('That storage path does not belong to this business.');
    }
    const logoUrl = this.logoPublicUrl(dto.storagePath);
    const { data, error } = await this.supabase
      .forUser(token)
      .from('businesses')
      .update({ logo_url: logoUrl, logo_path: dto.storagePath })
      .eq('id', businessId)
      .select('id, logo_url, logo_path')
      .maybeSingle();
    if (error) throw dbError(error);
    if (!data) throw new NotFoundException('Business not found, or you are not an admin of it.');
    return { logoUrl };
  }

  /** Remove the stored object and clear the columns. */
  async deleteLogo(token: string, userId: string, businessId: string) {
    await this.assertLogoAdmin(token, userId, businessId);
    const db = this.supabase.forUser(token);
    const { data: biz } = await db.from('businesses').select('logo_path').eq('id', businessId).maybeSingle();
    const path = (biz as any)?.logo_path as string | null;
    if (path) {
      const { error: rmError } = await db.storage.from(LOGO_BUCKET).remove([path]);
      if (rmError) throw dbError(rmError);
    }
    const { error } = await db
      .from('businesses')
      .update({ logo_url: null, logo_path: null })
      .eq('id', businessId);
    if (error) throw dbError(error);
    return { ok: true };
  }
}
