import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';

/** Shape of an error returned by supabase-js / PostgREST. */
export interface DbError {
  message?: string;
  code?: string;
  details?: string | null;
  hint?: string | null;
}

const logger = new Logger('Database');

/**
 * Business-rule violations raised by our own triggers/functions carry
 * SQLSTATE P0001 and a machine-readable `hint` (see the
 * production_hardening migration). Their messages are written for end users,
 * so they are safe to return. Everything else is an internal detail.
 */
const RULE_STATUS: Record<string, 'bad_request' | 'conflict' | 'forbidden' | 'not_found'> = {
  free_plan_limit: 'forbidden',
  invoice_void: 'conflict',
  invoice_has_payments: 'conflict',
  invoice_locked_paid: 'conflict',
  invoice_status_managed: 'bad_request',
  invoice_status_not_allowed: 'bad_request',
  invoice_draft: 'conflict',
  overpayment: 'bad_request',
  customer_not_in_business: 'bad_request',
  product_not_in_business: 'bad_request',
  invoice_not_in_business: 'bad_request',
  // Business OS (v2)
  cross_business_reference: 'bad_request',
  assignee_not_member: 'bad_request',
  courier_field_locked: 'forbidden',
  delivery_closed: 'conflict',
  delivery_status_not_allowed: 'forbidden',
  task_field_locked: 'forbidden',
  attendance_locked: 'forbidden',
  attendance_closed: 'conflict',
  already_on_shift: 'conflict',
  not_on_shift: 'conflict',
  already_on_break: 'conflict',
  not_on_break: 'conflict',
  nothing_away: 'conflict',
  break_kind_invalid: 'bad_request',
  work_mode_invalid: 'bad_request',
  remote_not_allowed: 'forbidden',
  leave_not_pending: 'conflict',
  order_item_product_locked: 'bad_request',
  order_not_found: 'not_found',
  order_already_invoiced: 'conflict',
  order_not_live: 'bad_request',
  shift_already_open: 'conflict',
  shift_not_open: 'conflict',
  shift_opening_invalid: 'bad_request',
  shift_count_invalid: 'bad_request',
  return_not_paid: 'conflict',
  return_qty_invalid: 'bad_request',
  return_method_invalid: 'bad_request',
  discount_invalid: 'bad_request',
  variant_parent_invalid: 'bad_request',
  variant_label_required: 'bad_request',
  batch_invalid: 'bad_request',
  batch_expiry_required: 'bad_request',
  batch_already_expired: 'bad_request',
  batch_insufficient: 'conflict',
  batch_expired: 'conflict',
  stock_insufficient: 'conflict',
  // One business type / one business per account
  business_type_locked: 'forbidden',
  business_limit: 'forbidden',
  payslip_deductions_exceed_gross: 'bad_request',
  version_conflict: 'conflict',
  location_required: 'bad_request',
  outside_geofence: 'forbidden',
  leave_overlap: 'conflict',
  leave_balance_insufficient: 'bad_request',
  invalid_progress: 'bad_request',
  not_found: 'not_found',
  already_converted: 'conflict',
  lead_unqualified: 'bad_request',
  // Work management (Phase A)
  task_dependency_cycle: 'conflict',
  task_parent_cycle: 'conflict',
  comment_locked: 'forbidden',
  import_forbidden: 'forbidden',
  invalid_status: 'bad_request',
  invalid_range: 'bad_request',
  // Inbox (Phase B)
  conversation_field_locked: 'forbidden',
  channel_field_locked: 'forbidden',
  assignment_rule_empty: 'bad_request',
  // Lead attribution (Phase B3)
  attribution_locked: 'forbidden',
  // CRM gaps (Phase B4)
  score_locked: 'forbidden',
  deal_lost: 'conflict',
  // Proposals (Phase H)
  proposal_converted: 'conflict',
  proposal_not_accepted: 'bad_request',
  proposal_not_sent: 'bad_request',
  proposal_send_invalid: 'bad_request',
  // Finance (Phase C)
  recurring_invalid_items: 'bad_request',
  recurring_ended: 'conflict',
  recurring_started: 'conflict',
  expense_from_payroll: 'conflict',
  reminder_invalid_offsets: 'bad_request',
  reminder_invalid_channels: 'bad_request',
  reminder_whatsapp_incomplete: 'bad_request',
};

/**
 * Maps a database error to an HTTP exception without leaking table names,
 * column names, constraint names or SQL to the client. The raw error is logged
 * (server side only) so it stays diagnosable.
 */
export function dbError(error: DbError, fallback = 'We could not complete that request. Please try again.'): HttpException {
  const code = error?.code ?? '';
  const hint = error?.hint ?? '';
  const message = error?.message ?? '';

  if (code === 'P0001' && hint && RULE_STATUS[hint]) {
    const body = { message, error: hint };
    switch (RULE_STATUS[hint]) {
      case 'conflict': return new ConflictException(body);
      case 'forbidden': return new ForbiddenException(body);
      case 'not_found': return new NotFoundException(body);
      default: return new BadRequestException(body);
    }
  }
  // A client-side timeout (forUser(token, { timeoutMs })) or a dropped connection: nothing about the
  // request was wrong, the database was slow or unreachable — retryable, so 503 rather than 400.
  if (!code && /^(TimeoutError|AbortError|FetchError|TypeError: fetch failed)/.test(message)) {
    logger.warn(`Database call did not complete: ${message.slice(0, 80)}`);
    return new ServiceUnavailableException({ message: 'Raqimo is taking too long to reach your data. Please try again in a moment.', error: 'db_timeout' });
  }
  if (code === '42501') return new ForbiddenException('You do not have permission to do that.');
  if (code === 'PGRST116') return new NotFoundException('Not found.');
  if (code === '23505') return new ConflictException('That already exists.');
  if (code === '23503') return new ConflictException('This record is linked to other records and cannot be changed this way.');
  if (code === '23514' || code === '22P02' || code === '22003' || code === '22007' || code === '22008') {
    return new BadRequestException('Some of the values are not valid. Please check and try again.');
  }

  logger.error(`Unmapped database error code=${code || 'none'} hint=${hint || 'none'}: ${message}`);
  return new BadRequestException(fallback);
}

/**
 * Escapes a user search term for a PostgREST `or=(…)` filter. Commas,
 * parentheses, dots and quotes would otherwise let a search box add its own
 * filter clauses ("x,status.eq.paid"), and `%`/`_` are LIKE wildcards.
 * Returns null when nothing searchable is left.
 */
export function searchTerm(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const cleaned = raw
    .normalize('NFKC')
    .replace(/[,()"'\\:%_*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return cleaned.length ? cleaned : null;
}

/** Builds `col.ilike.*term*` clauses for an `or()` filter from a safe term. */
export function ilikeAny(columns: string[], term: string): string {
  // PostgREST accepts * as the LIKE wildcard in URL filters; the term itself
  // has had every filter-syntax character removed by searchTerm().
  return columns.map((c) => `${c}.ilike.*${term}*`).join(',');
}
