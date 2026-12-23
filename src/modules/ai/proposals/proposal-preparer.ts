import type { SupabaseService } from '../../../supabase/supabase.service';
import { businessToday } from '../../../common/time/business-date';
import { PAYMENT_METHODS, type PaymentMethod } from '../../payments/payments.dto';

type Db = ReturnType<SupabaseService['forUser']>;
export interface PreparedProposal { arguments: Record<string, unknown>; summary: string; problems: string[] }

/** The saved price of the one active product with this name (or the only one containing it); null when there is no single match. */
async function savedPrice(db: Db, businessId: string, name: string): Promise<number | null> {
  const safe = name.replace(/[\\%_]/g, (c) => `\\${c}`);
  for (const pattern of [safe, `%${safe}%`]) {
    const { data } = await db.from('products').select('unit_price').eq('business_id', businessId).eq('is_active', true).ilike('name', pattern).limit(2);
    if (data?.length) return data.length === 1 && Number(data[0].unit_price) > 0 ? Number(data[0].unit_price) : null;
  }
  return null;
}

/**
 * Normalises what the model proposed into exactly what will be executed, and
 * lists anything that would stop it (so the UI can say so before Confirm).
 * The same rules are enforced again on confirm and by the database.
 */
export async function prepareProposal(
  db: Db,
  businessId: string,
  tool: string,
  raw: Record<string, unknown>,
  currency: string,
  ar = false,
): Promise<PreparedProposal> {
  // Dispatch new tools to dedicated helpers (each returns early).
  if (tool === 'create_customer')       return prepareCreateCustomer(db, businessId, raw, ar);
  if (tool === 'void_invoice')           return prepareVoidInvoice(db, businessId, raw, ar);
  if (tool === 'edit_invoice')           return prepareEditInvoice(db, businessId, raw, ar);
  if (tool === 'send_payment_reminder')  return prepareSendPaymentReminder(db, businessId, raw, ar);

  // Problems and the summary are shown to the owner as-is, in their language.
  const t = (en: string, arText: string) => (ar ? arText : en);
  const problems: string[] = [];
  const num = (v: unknown) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
  const date = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);

  if (tool === 'create_invoice') {
    const items = (Array.isArray(raw.items) ? raw.items : []).slice(0, 50).map((i: any) => ({
      description: String(i?.description ?? '').trim().slice(0, 300),
      quantity: Number.isFinite(num(i?.quantity)) && num(i?.quantity) > 0 ? num(i?.quantity) : 1,
      unit_price: Number.isFinite(num(i?.unit_price)) && num(i?.unit_price) >= 0 ? num(i?.unit_price) : null,
    })).filter((i) => i.description);
    if (!items.length) problems.push(t('No items.', 'لا توجد بنود.'));
    // The model sends 0 when it does not know the price. Use the saved price when exactly one product fits; never bill 0 by guess.
    for (const i of items) if (!i.unit_price) i.unit_price = await savedPrice(db, businessId, i.description);
    if (items.some((i) => i.unit_price === null)) problems.push(t('A price is missing.', 'سعر أحد البنود غير محدد.'));

    // Resolve the customer by name inside THIS business only.
    const name = typeof raw.customer_name === 'string' ? raw.customer_name.trim().slice(0, 120) : '';
    let customerId: string | null = null;
    let customerName: string | null = name || null;
    if (name) {
      const pattern = name.replace(/[\\%_]/g, (c) => `\\${c}`); // exact, case-insensitive
      const byName = await db.from('customers').select('id, name').eq('business_id', businessId).ilike('name', pattern).limit(2);
      let matches = byName.data ?? [];
      if (!matches.length) {
        const byAr = await db.from('customers').select('id, name').eq('business_id', businessId).ilike('name_ar', pattern).limit(2);
        matches = byAr.data ?? [];
      }
      if (matches.length === 1) { customerId = matches[0].id; customerName = matches[0].name; }
      else if (matches.length > 1) problems.push(t(`More than one customer is called "${name}".`, `يوجد أكثر من عميل باسم "${name}".`));
    }
    const dueDate = date(raw.due_date);
    if (dueDate && dueDate < businessToday()) problems.push(t('The due date is in the past.', 'تاريخ الاستحقاق في الماضي.'));
    const args = {
      customer_id: customerId,
      customer_name: customerName,
      new_customer: !!name && !customerId,
      items,
      due_date: dueDate,
      notes: typeof raw.notes === 'string' ? raw.notes.slice(0, 500) : null,
      discount: Number.isFinite(num(raw.discount)) && num(raw.discount) > 0 ? num(raw.discount) : 0,
      currency,
    };
    const isNew = !!name && !customerId && !problems.some((p) => p.includes(name));
    const lines = items.map((i) => `${i.quantity} × ${i.description}${i.unit_price !== null ? ` @ ${i.unit_price}` : ''}`).join(', ');
    return { arguments: args, summary: t(`Invoice${customerName ? ` for ${customerName}${isNew ? ' (new customer)' : ''}` : ''}: ${lines}`, `فاتورة${customerName ? ` لـ ${customerName}${isNew ? ' (عميل جديد)' : ''}` : ''}: ${lines}`), problems };
  }

  if (tool === 'record_expense') {
    const amount = num(raw.amount);
    if (!(amount > 0)) problems.push(t('The amount is missing.', 'المبلغ غير محدد.'));
    const spentAt = date(raw.spent_at) ?? businessToday();
    if (spentAt > businessToday()) problems.push(t('The date is in the future.', 'التاريخ في المستقبل.'));
    const category = (typeof raw.category === 'string' && raw.category.trim()) ? raw.category.trim().slice(0, 60) : 'Other';
    const args = {
      amount: amount > 0 ? amount : null,
      category,
      description: typeof raw.description === 'string' ? raw.description.trim().slice(0, 300) : null,
      spent_at: spentAt,
      currency,
    };
    return { arguments: args, summary: t(`Expense: ${category} — ${amount > 0 ? amount : '?'} ${currency} on ${spentAt}`, `مصروف: ${category} — ${amount > 0 ? amount : '?'} ${currency} بتاريخ ${spentAt}`), problems };
  }

  // record_payment
  const amount = num(raw.amount);
  if (!(amount > 0)) problems.push(t('The amount is missing.', 'المبلغ غير محدد.'));
  const invoiceNumber = typeof raw.invoice_number === 'string' ? raw.invoice_number.trim().toUpperCase() : '';
  const { data: inv } = invoiceNumber
    ? await db.from('invoices').select('id, invoice_number, total, amount_paid, status, currency')
        .eq('business_id', businessId).eq('invoice_number', invoiceNumber).maybeSingle()
    : { data: null as any };
  if (!inv) problems.push(t(`Invoice ${invoiceNumber || '?'} was not found.`, `لم يتم العثور على الفاتورة ${invoiceNumber || '?'}.`));
  else {
    const outstanding = Number(inv.total) - Number(inv.amount_paid);
    if (['void', 'draft', 'paid'].includes(inv.status)) problems.push(t(`Invoice ${inv.invoice_number} cannot take a payment (${inv.status}).`, `لا يمكن تسجيل دفعة على الفاتورة ${inv.invoice_number} (${inv.status}).`));
    else if (amount > outstanding + 0.005) problems.push(t(`That is more than the ${outstanding.toFixed(2)} ${inv.currency} still owed.`, `المبلغ أكبر من المتبقي ${outstanding.toFixed(2)} ${inv.currency}.`));
  }
  const method = (PAYMENT_METHODS as readonly string[]).includes(String(raw.method))
    ? (raw.method as PaymentMethod)
    : raw.method === 'wallet' ? 'mobile_wallet' : 'cash';
  const paidAt = date(raw.paid_at) ?? businessToday();
  if (paidAt > businessToday()) problems.push(t('The payment date is in the future.', 'تاريخ الدفع في المستقبل.'));
  const args = { invoice_id: inv?.id ?? null, invoice_number: inv?.invoice_number ?? invoiceNumber, amount: amount > 0 ? amount : null, method, paid_at: paidAt };
  return { arguments: args, summary: t(`Payment of ${amount > 0 ? amount : '?'} ${inv?.currency ?? currency} on ${args.invoice_number} (${method})`, `دفعة ${amount > 0 ? amount : '?'} ${inv?.currency ?? currency} على ${args.invoice_number} (${method})`), problems };
}

/** ── create_customer ── */
async function prepareCreateCustomer(
  db: Db,
  businessId: string,
  raw: Record<string, unknown>,
  ar: boolean,
): Promise<PreparedProposal> {
  const t = (en: string, arText: string) => (ar ? arText : en);
  const problems: string[] = [];

  const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 160) : '';
  if (!name) problems.push(t('Customer name is required.', 'اسم العميل مطلوب.'));
  else {
    const pattern = name.replace(/[\\%_]/g, (c) => `\\${c}`);
    const { data: existing } = await db.from('customers').select('id').eq('business_id', businessId).ilike('name', pattern).limit(1);
    if (existing?.length) problems.push(t(`A customer named "${name}" already exists.`, `يوجد عميل بالفعل باسم "${name}".`));
  }

  const nameAr = typeof raw.name_ar === 'string' ? raw.name_ar.trim().slice(0, 160) : null;
  const phone   = typeof raw.phone   === 'string' ? raw.phone.trim().slice(0, 40)    : null;
  const email   = typeof raw.email   === 'string' ? raw.email.trim().slice(0, 254)   : null;
  const company = typeof raw.company === 'string' ? raw.company.trim().slice(0, 160) : null;
  const notes   = typeof raw.notes   === 'string' ? raw.notes.trim().slice(0, 1000)  : null;

  const args = { name: name || null, name_ar: nameAr || null, phone: phone || null, email: email || null, company: company || null, notes: notes || null };
  return {
    arguments: args,
    summary: t(`New customer: ${name}${phone ? ` (${phone})` : ''}`, `عميل جديد: ${name}${phone ? ` (${phone})` : ''}`),
    problems,
  };
}

/** ── void_invoice ── */
async function prepareVoidInvoice(
  db: Db,
  businessId: string,
  raw: Record<string, unknown>,
  ar: boolean,
): Promise<PreparedProposal> {
  const t = (en: string, arText: string) => (ar ? arText : en);
  const problems: string[] = [];

  const invoiceNumber = typeof raw.invoice_number === 'string' ? raw.invoice_number.trim().toUpperCase() : '';
  if (!invoiceNumber) {
    problems.push(t('Invoice number is required.', 'رقم الفاتورة مطلوب.'));
    return { arguments: {}, summary: t('Void invoice', 'إلغاء فاتورة'), problems };
  }

  const { data: inv } = await db.from('invoices')
    .select('id, invoice_number, total, amount_paid, status, currency')
    .eq('business_id', businessId).eq('invoice_number', invoiceNumber).maybeSingle();

  if (!inv) {
    problems.push(t(`Invoice ${invoiceNumber} was not found.`, `لم يتم العثور على الفاتورة ${invoiceNumber}.`));
    return { arguments: { invoice_number: invoiceNumber }, summary: t(`Void ${invoiceNumber}`, `إلغاء ${invoiceNumber}`), problems };
  }
  if (inv.status === 'void') problems.push(t(`Invoice ${inv.invoice_number} is already void.`, `الفاتورة ${inv.invoice_number} ملغاة بالفعل.`));
  if (Number(inv.amount_paid) > 0) problems.push(t(`Invoice ${inv.invoice_number} has recorded payments. Remove the payments first, then void it.`, `الفاتورة ${inv.invoice_number} عليها مدفوعات. احذف المدفوعات أولاً ثم ألغِها.`));

  const reason = typeof raw.reason === 'string' ? raw.reason.trim().slice(0, 200) : null;
  const args = { invoice_id: inv.id, invoice_number: inv.invoice_number, reason };
  return {
    arguments: args,
    summary: t(`Void invoice ${inv.invoice_number} (${inv.total} ${inv.currency})`, `إلغاء الفاتورة ${inv.invoice_number} (${inv.total} ${inv.currency})`),
    problems,
  };
}

/** ── edit_invoice ── */
async function prepareEditInvoice(
  db: Db,
  businessId: string,
  raw: Record<string, unknown>,
  ar: boolean,
): Promise<PreparedProposal> {
  const t = (en: string, arText: string) => (ar ? arText : en);
  const problems: string[] = [];
  const date = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);

  const invoiceNumber = typeof raw.invoice_number === 'string' ? raw.invoice_number.trim().toUpperCase() : '';
  if (!invoiceNumber) {
    problems.push(t('Invoice number is required.', 'رقم الفاتورة مطلوب.'));
    return { arguments: {}, summary: t('Edit invoice', 'تعديل فاتورة'), problems };
  }

  const { data: inv } = await db.from('invoices')
    .select('id, invoice_number, total, amount_paid, status, currency, due_date, notes, discount_amount')
    .eq('business_id', businessId).eq('invoice_number', invoiceNumber).maybeSingle();

  if (!inv) {
    problems.push(t(`Invoice ${invoiceNumber} was not found.`, `لم يتم العثور على الفاتورة ${invoiceNumber}.`));
    return { arguments: { invoice_number: invoiceNumber }, summary: t(`Edit ${invoiceNumber}`, `تعديل ${invoiceNumber}`), problems };
  }
  if (inv.status === 'void') {
    problems.push(t(`Invoice ${inv.invoice_number} is void and cannot be edited.`, `الفاتورة ${inv.invoice_number} ملغاة ولا يمكن تعديلها.`));
  }
  if (inv.status === 'paid') {
    problems.push(t(`Invoice ${inv.invoice_number} is fully paid and cannot be edited.`, `الفاتورة ${inv.invoice_number} مدفوعة بالكامل ولا يمكن تعديلها.`));
  }

  const dueDate = date(raw.due_date);
  const notes   = typeof raw.notes === 'string' ? raw.notes.trim().slice(0, 2000) : undefined;
  const num = (v: unknown) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
  const discount = Number.isFinite(num(raw.discount)) && num(raw.discount) >= 0 ? num(raw.discount) : undefined;

  if (!dueDate && notes === undefined && discount === undefined) {
    problems.push(t('Nothing to edit — specify a due date, notes, or discount.', 'لا يوجد شيء للتعديل — حدد تاريخ الاستحقاق أو الملاحظات أو الخصم.'));
  }

  const changes: string[] = [];
  if (dueDate) changes.push(t(`due date → ${dueDate}`, `تاريخ الاستحقاق → ${dueDate}`));
  if (notes !== undefined) changes.push(t('notes updated', 'تم تحديث الملاحظات'));
  if (discount !== undefined) changes.push(t(`discount → ${discount}`, `خصم → ${discount}`));

  const args = {
    invoice_id: inv.id,
    invoice_number: inv.invoice_number,
    due_date: dueDate ?? null,
    notes: notes ?? null,
    discount: discount ?? null,
  };
  return {
    arguments: args,
    summary: t(
      `Edit ${inv.invoice_number}: ${changes.join(', ') || 'no changes specified'}`,
      `تعديل ${inv.invoice_number}: ${changes.join(', ') || 'لا تغييرات محددة'}`,
    ),
    problems,
  };
}

/** ── send_payment_reminder ── */
async function prepareSendPaymentReminder(
  db: Db,
  businessId: string,
  raw: Record<string, unknown>,
  ar: boolean,
): Promise<PreparedProposal> {
  const t = (en: string, arText: string) => (ar ? arText : en);
  const problems: string[] = [];

  const invoiceNumber = typeof raw.invoice_number === 'string' ? raw.invoice_number.trim().toUpperCase() : '';
  if (!invoiceNumber) {
    problems.push(t('Invoice number is required.', 'رقم الفاتورة مطلوب.'));
    return { arguments: {}, summary: t('Send payment reminder', 'إرسال تذكير بالدفع'), problems };
  }

  const { data: inv } = await db.from('invoices')
    .select('id, invoice_number, total, amount_paid, status, currency, customer:customers(name)')
    .eq('business_id', businessId).eq('invoice_number', invoiceNumber).maybeSingle();

  if (!inv) {
    problems.push(t(`Invoice ${invoiceNumber} was not found.`, `لم يتم العثور على الفاتورة ${invoiceNumber}.`));
    return { arguments: { invoice_number: invoiceNumber }, summary: t(`Reminder for ${invoiceNumber}`, `تذكير بالفاتورة ${invoiceNumber}`), problems };
  }
  if (inv.status === 'void') problems.push(t(`Invoice ${inv.invoice_number} is void — no reminder needed.`, `الفاتورة ${inv.invoice_number} ملغاة — لا داعي لتذكير.`));
  if (inv.status === 'paid') problems.push(t(`Invoice ${inv.invoice_number} is fully paid — no reminder needed.`, `الفاتورة ${inv.invoice_number} مدفوعة بالكامل — لا داعي لتذكير.`));

  const outstanding = Number(inv.total) - Number(inv.amount_paid);
  const lang = typeof raw.language === 'string' && ['ar', 'en'].includes(raw.language) ? (raw.language as 'ar' | 'en') : (ar ? 'ar' : 'en');
  const note = typeof raw.note === 'string' ? raw.note.trim().slice(0, 200) : null;
  const customerName = (inv.customer as any)?.name ?? null;

  const args = { invoice_id: inv.id, invoice_number: inv.invoice_number, language: lang, note };
  return {
    arguments: args,
    summary: t(
      `Reminder for ${inv.invoice_number} (${outstanding.toFixed(2)} ${inv.currency}${customerName ? ` — ${customerName}` : ''})`,
      `تذكير بالفاتورة ${inv.invoice_number} (${outstanding.toFixed(2)} ${inv.currency}${customerName ? ` — ${customerName}` : ''})`,
    ),
    problems,
  };
}
