import { Injectable, Logger } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { runInBackground } from '../background';

export interface AuditEntry {
  businessId: string | null;
  userId: string | null;
  /** Dotted verb, e.g. "invoice.create", "payment.delete", "ai.confirm". */
  action: string;
  /** Table / entity the action touched, e.g. "invoices". */
  entity: string;
  entityId?: string | null;
  /** Small, non-sensitive summary of what changed (never tokens or secrets). */
  details?: Record<string, unknown> | null;
  ip?: string | null;
}

/**
 * Append-only audit trail for consequential business operations
 * (`public.audit_log`, readable by business owners/admins under RLS, writable
 * only by the service role — users can never edit their own trail).
 *
 * Best-effort by design: a failure to write an audit row is logged loudly but
 * never fails the user's request. Previously this wrote to a table name that
 * did not exist ("audit_logs"), so nothing was ever recorded.
 */
@Injectable()
export class AuditService {
  private readonly logger = new Logger('Audit');

  constructor(private readonly supabase: SupabaseService) {}

  record(entry: AuditEntry): void {
    runInBackground('audit.write', () => this.write(entry));
  }

  private async write(e: AuditEntry) {
    try {
      const { error } = await this.supabase.admin().from('audit_log').insert({
        business_id: e.businessId,
        user_id: e.userId,
        action: e.action,
        table_name: e.entity,
        record_id: e.entityId ?? null,
        new_data: e.details ?? null,
        ip: e.ip ?? null,
      });
      if (error) this.logger.error(`audit ${e.action} not written: ${error.message}`);
    } catch (err) {
      this.logger.error(`audit ${e.action} not written: ${(err as Error).message}`);
    }
  }
}
