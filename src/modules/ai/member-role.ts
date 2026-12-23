import type { SupabaseService } from '../../supabase/supabase.service';

type Db = ReturnType<SupabaseService['forUser']>;

/** The caller's role in this business, read with their own token. */
export async function memberRole(db: Db, businessId: string, userId: string) {
  const { data } = await db.from('business_members').select('role').eq('business_id', businessId).eq('user_id', userId).maybeSingle();
  return (data?.role as string | undefined) ?? null;
}
