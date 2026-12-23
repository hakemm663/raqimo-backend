import type { SupabaseService } from '../../supabase/supabase.service';
import { dbError } from '../../common/db/db-error';

type Db = ReturnType<SupabaseService['forUser']>;
type Row = Record<string, any>;

/** The release goes out before its migration: until the function exists, the old read still works. Remove once 20270101001900 is live everywhere. */
const notThereYet = (e: { code?: string } | null) => e?.code === 'PGRST202' || e?.code === '42883';

/**
 * Full business rows for the signed-in user. The database blanks bank, registration
 * and tax-authority details for roles that may not see them; those columns cannot be
 * selected from `businesses` directly.
 */
export async function myBusinesses(db: Db): Promise<Row[]> {
  const { data, error } = await db.rpc('my_businesses');
  if (!notThereYet(error)) {
    if (error) throw dbError(error);
    return (data ?? []) as Row[];
  }
  const old = await db.from('businesses').select('*').order('created_at');
  if (old.error) throw dbError(old.error);
  return old.data ?? [];
}

/** What an invoice prints about its seller, or null when this member may not see it. */
export async function invoiceIssuer(db: Db, businessId: string): Promise<(Row & { name: string }) | null> {
  const { data, error } = await db.rpc('business_issuer', { p_business_id: businessId });
  if (!notThereYet(error)) {
    if (error) throw dbError(error);
    return (data as Row & { name: string }) ?? null;
  }
  const old = await db.from('businesses')
    .select('name, name_ar, logo_url, tax_number, commercial_register, phone, email, address, bank_name, bank_account_number, bank_iban, instapay_handle, wallet_number')
    .eq('id', businessId).maybeSingle();
  if (old.error) throw dbError(old.error);
  return old.data;
}
