import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { InvoicesService } from '../invoices/invoices.service';
import { dbError, ilikeAny, searchTerm } from '../../common/db/db-error';
import { businessToday } from '../../common/time/business-date';
import { CreateProposalDto, ListProposalsDto, UpdateProposalDto } from './proposals.dto';

type ItemRow = { description: string; descriptionAr?: string; quantity: number; unitPrice: number; productId?: string };
const toLineItems = (items: ItemRow[]) =>
  items.map((i) => ({
    description: i.description,
    descriptionAr: i.descriptionAr ?? null,
    quantity: Number(i.quantity),
    unitPrice: Number(i.unitPrice),
    lineTotal: Number(i.quantity) * Number(i.unitPrice),
    productId: i.productId ?? null,
  }));

const SELECTION = `
  id, proposal_number, title, status, currency,
  line_items, subtotal, discount, total, valid_until, notes,
  sent_at, responded_at, converted_invoice_id, created_at, updated_at,
  customer:customers ( id, code, name, name_ar, phone, email ),
  deal:deals ( id, title, stage )
`;

@Injectable()
export class ProposalsService {
  constructor(
    private readonly supabase: SupabaseService,
    private readonly invoices: InvoicesService,
  ) {}

  async create(token: string, userId: string, businessId: string, dto: CreateProposalDto) {
    const db = this.supabase.forUser(token);
    const lineItems = toLineItems(dto.items as ItemRow[]);
    const { data, error } = await db
      .from('proposals')
      .insert({
        business_id: businessId,
        customer_id: dto.customerId ?? null,
        deal_id: dto.dealId ?? null,
        title: dto.title.trim(),
        currency: dto.currency ?? 'EGP',
        line_items: lineItems,
        discount: dto.discount ?? 0,
        valid_until: dto.validUntil ?? null,
        notes: dto.notes?.trim() ?? null,
        created_by: userId,
      })
      .select(SELECTION)
      .single();
    if (error) throw dbError(error, 'Could not create proposal.');
    return data;
  }

  async list(token: string, businessId: string, dto: ListProposalsDto) {
    const db = this.supabase.forUser(token);
    const page = dto.page ?? 1;
    const limit = Math.min(dto.limit ?? 20, 100);
    const from = (page - 1) * limit;

    let q = db
      .from('proposals')
      .select(SELECTION, { count: 'exact' })
      .eq('business_id', businessId)
      .order('created_at', { ascending: false });

    if (dto.status) q = q.eq('status', dto.status);
    if (dto.customerId) q = q.eq('customer_id', dto.customerId);
    if (dto.dealId) q = q.eq('deal_id', dto.dealId);
    const term = searchTerm(dto.q);
    if (term) q = q.or(ilikeAny(['title', 'proposal_number'], term));

    const { data, error, count } = await q.range(from, from + limit - 1);
    if (error) throw dbError(error);
    return { total: count ?? 0, page, limit, items: data ?? [] };
  }

  async findOne(token: string, businessId: string, id: string) {
    const { data, error } = await this.supabase
      .forUser(token)
      .from('proposals')
      .select(SELECTION)
      .eq('id', id)
      .eq('business_id', businessId)
      .single();
    if (error || !data) throw new NotFoundException('Proposal not found.');
    return data;
  }

  async update(token: string, businessId: string, id: string, dto: UpdateProposalDto) {
    const existing = await this.findOne(token, businessId, id);
    if (!['draft', 'sent'].includes(existing.status as string)) {
      throw new BadRequestException('Only draft or sent proposals can be edited.');
    }
    const patch: Record<string, unknown> = {};
    if (dto.title !== undefined) patch['title'] = dto.title.trim();
    if (dto.customerId !== undefined) patch['customer_id'] = dto.customerId;
    if (dto.dealId !== undefined) patch['deal_id'] = dto.dealId;
    if (dto.currency !== undefined) patch['currency'] = dto.currency;
    if (dto.discount !== undefined) patch['discount'] = dto.discount;
    if (dto.validUntil !== undefined) patch['valid_until'] = dto.validUntil;
    if (dto.notes !== undefined) patch['notes'] = dto.notes?.trim() ?? null;
    if (dto.items !== undefined) patch['line_items'] = toLineItems(dto.items as ItemRow[]);

    const { data, error } = await this.supabase
      .forUser(token)
      .from('proposals')
      .update(patch)
      .eq('id', id)
      .eq('business_id', businessId)
      .select(SELECTION)
      .single();
    if (error) throw dbError(error, 'Could not update proposal.');
    return data;
  }

  async send(token: string, businessId: string, id: string) {
    const { data, error } = await this.supabase
      .forUser(token)
      .from('proposals')
      .update({ status: 'sent', sent_at: new Date().toISOString() })
      .eq('id', id)
      .eq('business_id', businessId)
      .select(SELECTION)
      .single();
    if (error) throw dbError(error, 'Could not send proposal.');
    if (!data) throw new NotFoundException('Proposal not found.');
    return data;
  }

  async accept(token: string, businessId: string, id: string) {
    const { data, error } = await this.supabase
      .forUser(token)
      .from('proposals')
      .update({ status: 'accepted', responded_at: new Date().toISOString() })
      .eq('id', id)
      .eq('business_id', businessId)
      .select(SELECTION)
      .single();
    if (error) throw dbError(error, 'Could not accept proposal.');
    if (!data) throw new NotFoundException('Proposal not found.');
    return data;
  }

  async reject(token: string, businessId: string, id: string) {
    const { data, error } = await this.supabase
      .forUser(token)
      .from('proposals')
      .update({ status: 'rejected', responded_at: new Date().toISOString() })
      .eq('id', id)
      .eq('business_id', businessId)
      .select(SELECTION)
      .single();
    if (error) throw dbError(error, 'Could not reject proposal.');
    if (!data) throw new NotFoundException('Proposal not found.');
    return data;
  }

  async remove(token: string, businessId: string, id: string) {
    const existing = await this.findOne(token, businessId, id);
    if (existing.status !== 'draft') {
      throw new BadRequestException('Only draft proposals can be deleted.');
    }
    const { error } = await this.supabase
      .forUser(token)
      .from('proposals')
      .delete()
      .eq('id', id)
      .eq('business_id', businessId);
    if (error) throw dbError(error, 'Could not delete proposal.');
    return { deleted: true };
  }

  async convert(token: string, userId: string, businessId: string, id: string) {
    const proposal = await this.findOne(token, businessId, id);
    if (proposal.status !== 'accepted') {
      throw new BadRequestException('Only accepted proposals can be converted to an invoice.');
    }

    const lineItems = (proposal.line_items as ItemRow[]) ?? [];
    const invoice = await this.invoices.create(token, userId, businessId, {
      customerId: (proposal.customer as any)?.id ?? undefined,
      currency: proposal.currency as any,
      issueDate: businessToday(),
      notes: proposal.notes ?? undefined,
      discountAmount: Number(proposal.discount ?? 0),
      items: lineItems.map((it: any) => ({
        productId: it.productId ?? undefined,
        description: it.description,
        descriptionAr: it.descriptionAr ?? undefined,
        quantity: Number(it.quantity),
        unitPrice: Number(it.unitPrice),
      })),
    });

    const { data, error } = await this.supabase
      .forUser(token)
      .from('proposals')
      .update({ status: 'converted', converted_invoice_id: invoice.id })
      .eq('id', id)
      .eq('business_id', businessId)
      .select(SELECTION)
      .single();
    if (error) throw dbError(error, 'Could not mark proposal as converted.');
    return { proposal: data, invoice };
  }
}
