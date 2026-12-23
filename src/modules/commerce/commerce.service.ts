import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { TableRepo, toColumns } from '../../common/db/table-repo';
import { dbError } from '../../common/db/db-error';
import {
  CloseShiftDto, CreateOrderDto, ListOrdersDto, ListStockDto, OpenShiftDto, OrderInvoiceDto, OrderItemDto, OrderStatus, OrderStatusDto,
  PosExchangeDto, PosReturnDto, ReturnLookupDto, StockMovementDto, UpdateOrderDto,
} from './commerce.dto';

const ORDER_SELECT = '*, customer:customers(id, name, phone), items:order_items(id, product_id, description, quantity, unit_price, line_total)';

/** Allowed next statuses. Stock follows automatically in the database. */
const NEXT: Record<OrderStatus, OrderStatus[]> = {
  draft: ['confirmed', 'cancelled'],
  confirmed: ['fulfilling', 'ready', 'dispatched', 'delivered', 'cancelled'],
  fulfilling: ['ready', 'dispatched', 'delivered', 'cancelled'],
  ready: ['dispatched', 'delivered', 'cancelled'],
  dispatched: ['delivered', 'cancelled'],
  delivered: [],
  cancelled: [],
};
const EDITABLE: OrderStatus[] = ['draft', 'confirmed', 'fulfilling'];

/** Orders (POS, social, manual) and the stock ledger. */
@Injectable()
export class CommerceService {
  constructor(
    private readonly supabase: SupabaseService,
  ) {}

  private orders(t: string, b: string) { return new TableRepo(this.supabase.forUser(t), 'orders', b, 'Order not found.'); }

  listOrders(token: string, b: string, q: ListOrdersDto) {
    return this.orders(token, b).list({
      select: ORDER_SELECT,
      eq: { status: q.status, channel: q.channel, customer_id: q.customerId },
      search: { raw: q.search, columns: ['order_number', 'notes'] },
      refine: (x) => {
        if (q.from) x = x.gte('created_at', q.from);
        if (q.to) x = x.lte('created_at', q.to);
        return x;
      },
      order: { column: 'created_at', ascending: false },
      limit: q.limit, offset: q.offset,
    });
  }

  getOrder(token: string, b: string, id: string) { return this.orders(token, b).get(id, ORDER_SELECT); }

  private itemRows(b: string, orderId: string, items: OrderItemDto[]) {
    return items.map((i) => ({
      order_id: orderId, business_id: b, product_id: i.productId ?? null,
      description: i.description.trim(), quantity: i.quantity, unit_price: i.unitPrice,
    }));
  }

  async createOrder(token: string, b: string, dto: CreateOrderDto) {
    const db = this.supabase.forUser(token);
    // Lines go in while the order is a draft, then it goes live in one step,
    // so stock moves once for the whole basket.
    const order = await this.orders(token, b).insert({
      ...toColumns(dto, { customerId: 'customer_id', dealId: 'deal_id', channel: 'channel', currency: 'currency_code', notes: 'notes' }),
      status: 'draft',
    }, 'id');
    const { error } = await db.from('order_items').insert(this.itemRows(b, order.id, dto.items));
    if (error) {
      await db.from('orders').delete().eq('business_id', b).eq('id', order.id);
      throw dbError(error);
    }
    const status = dto.status ?? 'confirmed';
    if (status !== 'draft') {
      try { await this.orders(token, b).update(order.id, { status }); }
      catch (e) {
        // Refused (not enough stock): the caller sees an error, so no half-made order may stay behind.
        await db.from('order_items').delete().eq('business_id', b).eq('order_id', order.id);
        await db.from('orders').delete().eq('business_id', b).eq('id', order.id).eq('status', 'draft');
        throw e;
      }
    }
    return this.getOrder(token, b, order.id);
  }

  async updateOrder(token: string, b: string, id: string, dto: UpdateOrderDto) {
    const current = await this.getOrder(token, b, id);
    if (!EDITABLE.includes(current.status)) {
      throw new ConflictException('This order has already been dispatched or closed, so it can no longer be edited.');
    }
    const db = this.supabase.forUser(token);
    const patch = toColumns(dto, { customerId: 'customer_id', notes: 'notes' });
    if (Object.keys(patch).length) await this.orders(token, b).update(id, patch, 'id');
    if (dto.items) {
      const del = await db.from('order_items').delete().eq('business_id', b).eq('order_id', id);
      if (del.error) throw dbError(del.error);
      const ins = await db.from('order_items').insert(this.itemRows(b, id, dto.items));
      if (ins.error) throw dbError(ins.error);
    }
    return this.getOrder(token, b, id);
  }

  async setStatus(token: string, b: string, id: string, dto: OrderStatusDto) {
    const current = await this.getOrder(token, b, id);
    if (current.status === dto.status) return current;
    if (!NEXT[current.status as OrderStatus].includes(dto.status)) {
      throw new BadRequestException(`An order that is ${current.status} cannot move to ${dto.status}.`);
    }
    await this.orders(token, b).update(id, { status: dto.status }, 'id');
    return this.getOrder(token, b, id);
  }

  /**
   * Bill an order (cashier, sales or accounting). mode=paid_now also records
   * the payment — a counter/POS sale. Runs as one database transaction
   * (order_checkout) so an order is never invoiced twice.
   */
  async invoiceOrder(token: string, b: string, id: string, dto: OrderInvoiceDto) {
    const before = await this.getOrder(token, b, id);
    const { data: invoiceId, error } = await this.supabase.forUser(token).rpc('order_checkout', {
      p_order_id: id, p_mode: dto.mode ?? 'sent', p_method: dto.paymentMethod ?? 'cash', p_due: dto.dueDate?.slice(0, 10) ?? null,
      // Sent only when there is one: VAT is then charged on (subtotal - discount).
      ...(dto.discount ? { p_discount: dto.discount } : {}),
    });
    if (error) throw dbError(error);
    // A counter sale that is paid is handed over on the spot: close it, so it
    // never shows up as "waiting to be prepared". Stock already left on confirm.
    if (dto.mode === 'paid_now' && before.channel === 'pos' && ['confirmed', 'fulfilling', 'ready'].includes(before.status)) {
      await this.orders(token, b).update(id, { status: 'delivered' }, 'id');
    }
    // Cashiers can't open the finance ledger (RLS), so the receipt is built
    // from the order itself; managers open the invoice by id.
    const order = await this.getOrder(token, b, id);
    return {
      order,
      receipt: {
        invoiceId: invoiceId as string,
        orderNumber: order.order_number,
        total: Number(order.total),
        currency: order.currency_code,
        paid: (dto.mode ?? 'sent') === 'paid_now',
        method: (dto.mode ?? 'sent') === 'paid_now' ? (dto.paymentMethod ?? 'cash') : null,
      },
    };
  }

  listStock(token: string, b: string, q: ListStockDto) {
    return new TableRepo(this.supabase.forUser(token), 'stock_movements', b).list({
      select: '*, product:products(id, name, sku)',
      eq: { product_id: q.productId },
      order: { column: 'created_at', ascending: false },
      limit: q.limit, offset: q.offset,
    });
  }

  async addStock(token: string, b: string, dto: StockMovementDto) {
    if (dto.reason === 'purchase' && dto.qtyChange < 0) throw new BadRequestException('A purchase adds stock — use a positive quantity.');
    const row = await new TableRepo(this.supabase.forUser(token), 'stock_movements', b).insert({
      product_id: dto.productId, qty_change: dto.qtyChange, reason: dto.reason, note: dto.note?.trim() || null,
    });
    const { data } = await this.supabase.forUser(token).from('products').select('id, name, stock_qty, low_stock_threshold')
      .eq('business_id', b).eq('id', dto.productId).maybeSingle();
    return { movement: row, product: data };
  }

  /** What the printed receipt shows; the database checks the caller may sell. */
  async receipt(token: string, b: string, id: string) {
    await this.getOrder(token, b, id);
    return this.rpc(token, 'pos_receipt', { p_order_id: id });
  }

  currentShift(token: string, b: string) {
    return this.rpc(token, 'pos_shift_current', { p_business: b });
  }

  openShift(token: string, b: string, dto: OpenShiftDto) {
    return this.rpc(token, 'pos_shift_open', { p_business: b, p_opening: dto.openingCash });
  }

  closeShift(token: string, b: string, dto: CloseShiftDto) {
    return this.rpc(token, 'pos_shift_close', { p_business: b, p_counted: dto.countedCash, p_notes: dto.notes?.trim() || null });
  }

  /** A sale by its invoice or order number, with what can still be returned; null when not found. */
  returnLookup(token: string, b: string, dto: ReturnLookupDto) {
    return this.rpc(token, 'pos_return_lookup', { p_business: b, p_code: dto.code.trim() });
  }

  /** Refund part or all of a paid sale; stock goes back and managers are told. */
  async refund(token: string, b: string, dto: PosReturnDto) {
    await this.getOrder(token, b, dto.orderId);
    return this.rpc(token, 'pos_return', {
      p_order_id: dto.orderId, p_lines: dto.lines, p_method: dto.method, p_reason: dto.reason?.trim() || null,
    });
  }

  /** Exchange: return lines of one sale and pay a new order with that credit first, in one step. */
  async exchange(token: string, b: string, dto: PosExchangeDto) {
    await this.getOrder(token, b, dto.returnOrderId);
    await this.getOrder(token, b, dto.newOrderId);
    return this.rpc(token, 'pos_exchange', {
      p_return_order: dto.returnOrderId, p_lines: dto.lines, p_reason: dto.reason?.trim() || null,
      p_new_order: dto.newOrderId, p_method: dto.method,
    });
  }

  private async rpc(token: string, fn: string, args: Record<string, unknown>) {
    const { data, error } = await this.supabase.forUser(token).rpc(fn, args);
    if (error) throw dbError(error);
    return data ?? null;
  }

  /** Tracked products at or below their reorder point (default 5). */
  async lowStock(token: string, b: string) {
    const { data, error } = await this.supabase.forUser(token).from('products')
      .select('id, name, sku, stock_qty, low_stock_threshold, unit_price')
      .eq('business_id', b).eq('track_stock', true).eq('is_active', true).order('stock_qty');
    if (error) throw dbError(error);
    return (data ?? []).filter((p: any) => Number(p.stock_qty) <= Number(p.low_stock_threshold ?? 5));
  }
}
