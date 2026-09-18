import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { NotificationsService } from '../notifications/notifications.service';
import { CreateBusinessDto, UpdateBusinessDto } from './businesses.dto';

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
  return r;
};

@Injectable()
export class BusinessesService {
  constructor(
    private readonly supabase: SupabaseService,
    private readonly notifications: NotificationsService,
  ) {}

  /** Only the businesses this user is a member of — enforced by RLS. */
  async listMine(token: string) {
    const db = this.supabase.forUser(token);
    const { data, error } = await db.from('businesses').select('*').order('created_at');
    if (error) throw new BadRequestException(error.message);
    return data;
  }

  async findOne(token: string, id: string) {
    const db = this.supabase.forUser(token);
    const { data, error } = await db.from('businesses').select('*').eq('id', id).maybeSingle();
    if (error) throw new BadRequestException(error.message);
    if (!data) throw new NotFoundException('Business not found.');
    return data;
  }

  async create(token: string, userId: string, dto: CreateBusinessDto) {
    const db = this.supabase.forUser(token);
    const { data, error } = await db
      .from('businesses')
      .insert({ ...toRow(dto), owner_id: userId })
      .select('*')
      .single();
    if (error) throw new BadRequestException(error.message);

    // Welcome + onboarding-health nudge (best-effort, never blocks creation).
    void (async () => {
      try {
        const health = await this.notifications.accountHealth(token, (data as any).id);
        await this.notifications.notifyAccountCreated({
          userId, businessId: (data as any).id, percent: health.percent, missingCount: health.missing.length,
        });
      } catch { /* non-fatal */ }
    })();

    return data; // the owner is enrolled as a member by database trigger
  }

  async update(token: string, id: string, dto: UpdateBusinessDto) {
    const db = this.supabase.forUser(token);
    const { data, error } = await db.from('businesses').update(toRow(dto)).eq('id', id).select('*').maybeSingle();
    if (error) throw new BadRequestException(error.message);
    if (!data) throw new NotFoundException('Business not found, or you are not an admin of it.');
    return data;
  }

  async members(token: string, id: string) {
    const db = this.supabase.forUser(token);
    const { data, error } = await db.from('business_members').select('user_id, role, created_at').eq('business_id', id);
    if (error) throw new BadRequestException(error.message);
    return data;
  }
}
