import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { CreateProductDto, ListProductsDto, UpdateProductDto } from './products.dto';
import { dbError, ilikeAny, searchTerm } from '../../common/db/db-error';

const toRow = (d: Partial<CreateProductDto>) => {
  const r: Record<string, unknown> = {};
  if (d.name !== undefined) r.name = d.name;
  if (d.nameAr !== undefined) r.name_ar = d.nameAr;
  if (d.unit !== undefined) r.unit = d.unit;
  if (d.unitPrice !== undefined) r.unit_price = d.unitPrice;
  if (d.costPrice !== undefined) r.cost_price = d.costPrice;
  if (d.vatRate !== undefined) r.vat_rate = d.vatRate;
  if (d.isActive !== undefined) r.is_active = d.isActive;
  if (d.sku !== undefined) r.sku = d.sku || null;
  if (d.trackStock !== undefined) r.track_stock = d.trackStock;
  if (d.lowStockThreshold !== undefined) r.low_stock_threshold = d.lowStockThreshold;
  if (d.allowNegativeStock !== undefined) r.allow_negative_stock = d.allowNegativeStock;
  return r;
};

@Injectable()
export class ProductsService {
  constructor(private readonly supabase: SupabaseService) {}

  async list(token: string, businessId: string, q: ListProductsDto) {
    const db = this.supabase.forUser(token);
    const limit = q.limit ?? 50;
    const offset = q.offset ?? 0;

    let query = db
      .from('products')
      .select('*', { count: 'exact' })
      .eq('business_id', businessId)
      .order('name')
      .range(offset, offset + limit - 1);

    if (q.activeOnly !== false) query = query.eq('is_active', true);
    const term = searchTerm(q.search);
    if (term) query = query.or(ilikeAny(['name', 'name_ar', 'sku'], term));

    const { data, error, count } = await query;
    if (error) throw dbError(error);
    return { data, pagination: { total: count ?? 0, limit, offset } };
  }

  /**
   * Product intelligence: what sells, what earns, what's stalling. Built from
   * the sales rollups the invoice_items trigger maintains, plus average margin
   * from any captured cost prices. No manual tracking by the user required.
   */
  async insights(token: string, businessId: string) {
    const db = this.supabase.forUser(token);
    const { data, error } = await db
      .from('products')
      .select('id, name, name_ar, unit, unit_price, cost_price, times_sold, total_qty, total_revenue, last_sold_at')
      .eq('business_id', businessId);
    if (error) throw dbError(error);

    const rows = data ?? [];
    const withMargin = rows.map((p: any) => {
      const margin = p.cost_price != null ? Number(p.unit_price) - Number(p.cost_price) : null;
      const marginPct = margin != null && Number(p.unit_price) > 0 ? (margin / Number(p.unit_price)) * 100 : null;
      return { ...p, unit_margin: margin, margin_pct: marginPct != null ? Number(marginPct.toFixed(1)) : null };
    });

    const sold = withMargin.filter((p) => p.times_sold > 0);
    const byRevenue = [...sold].sort((a, b) => Number(b.total_revenue) - Number(a.total_revenue));
    const byMargin = withMargin
      .filter((p) => p.margin_pct != null)
      .sort((a, b) => (b.margin_pct as number) - (a.margin_pct as number));
    const cutoff = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString();
    const slowMovers = sold.filter((p) => !p.last_sold_at || p.last_sold_at < cutoff);

    return {
      totals: {
        products: rows.length,
        sold: sold.length,
        revenue: sold.reduce((s, p) => s + Number(p.total_revenue), 0),
      },
      bestSellers: byRevenue.slice(0, 5),
      marginLeaders: byMargin.slice(0, 5),
      slowMovers: slowMovers.slice(0, 5),
      missingCost: withMargin.filter((p) => p.cost_price == null && p.times_sold > 0).slice(0, 10),
    };
  }

  async findOne(token: string, businessId: string, id: string) {
    const db = this.supabase.forUser(token);
    const { data, error } = await db
      .from('products')
      .select('*')
      .eq('business_id', businessId)
      .eq('id', id)
      .maybeSingle();
    if (error) throw dbError(error);
    if (!data) throw new NotFoundException('Product not found.');
    return data;
  }

  /** One code per product in a business, so a scan never rings up the wrong item. */
  private async assertCodeFree(token: string, businessId: string, sku: string | undefined, selfId?: string) {
    if (!sku) return;
    let q = this.supabase.forUser(token).from('products').select('id, name')
      .eq('business_id', businessId).ilike('sku', sku.replace(/[\\%_]/g, (c) => `\\${c}`)).limit(1);
    if (selfId) q = q.neq('id', selfId);
    const { data, error } = await q;
    if (error) throw dbError(error);
    if (data?.length) throw new ConflictException(`${data[0].name} already uses the code ${sku}.`);
  }

  async create(token: string, businessId: string, dto: CreateProductDto) {
    const db = this.supabase.forUser(token);
    await this.assertCodeFree(token, businessId, dto.sku);
    const { data, error } = await db
      .from('products')
      .insert({ ...toRow(dto), business_id: businessId })
      .select('*')
      .single();
    if (error) throw dbError(error);
    return data;
  }

  async update(token: string, businessId: string, id: string, dto: UpdateProductDto) {
    const db = this.supabase.forUser(token);
    await this.findOne(token, businessId, id);
    await this.assertCodeFree(token, businessId, dto.sku, id);
    const { data, error } = await db
      .from('products')
      .update(toRow(dto))
      .eq('business_id', businessId)
      .eq('id', id)
      .select('*')
      .maybeSingle();
    if (error) throw dbError(error);
    if (!data) throw new NotFoundException('Product not found.');
    return data;
  }

  /**
   * A product that already appears on invoices is archived (hidden from
   * pickers, kept for sales history); an unused one is deleted.
   */
  async remove(token: string, businessId: string, id: string) {
    const db = this.supabase.forUser(token);
    await this.findOne(token, businessId, id);
    const { count } = await db.from('invoice_items').select('id', { count: 'exact', head: true }).eq('product_id', id);
    if ((count ?? 0) > 0) {
      const { error } = await db.from('products').update({ is_active: false })
        .eq('business_id', businessId).eq('id', id);
      if (error) throw dbError(error);
      return { id, deleted: false, archived: true };
    }
    const { error } = await db.from('products').delete().eq('business_id', businessId).eq('id', id);
    if (error) throw dbError(error);
    return { id, deleted: true, archived: false };
  }
}
