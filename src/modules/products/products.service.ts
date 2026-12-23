import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import {
  CreateProductDto, CreateVariantsDto, ImageCompleteDto, ImageUploadUrlDto, IMAGE_CONTENT_TYPES, ImportProductsDto,
  ListBatchesDto, ListProductsDto, ReceiveBatchesDto, UpdateProductDto, WriteOffBatchDto,
} from './products.dto';
import { dbError, ilikeAny, searchTerm } from '../../common/db/db-error';
import { loadEnv } from '../../config/env';
import { addDays, businessToday } from '../../common/time/business-date';
import { UnsafeUrlError } from '../businesses/knowledge/safe-fetch';
import { fetchPhoto } from './product-photo';
import { InsightRow, MovementRow, movementTrend, sellable, stockSummary } from './products.stock';
import { CleanRow, cleanRow, ExistingProduct, ImportIssue, planImport, StylePlan } from './products.import';

const IMAGE_BUCKET = 'product-images';
const IMAGE_EXT: Record<(typeof IMAGE_CONTENT_TYPES)[number], string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/avif': 'avif',
};

const toRow = (d: Partial<CreateProductDto>) => {
  const r: Record<string, unknown> = {};
  if (d.name !== undefined) r.name = d.name;
  if (d.nameAr !== undefined) r.name_ar = d.nameAr;
  if (d.description !== undefined) r.description = d.description.trim() || null;
  if (d.unit !== undefined) r.unit = d.unit;
  if (d.unitPrice !== undefined) r.unit_price = d.unitPrice;
  if (d.costPrice !== undefined) r.cost_price = d.costPrice;
  if (d.vatRate !== undefined) r.vat_rate = d.vatRate;
  if (d.isActive !== undefined) r.is_active = d.isActive;
  if (d.sku !== undefined) r.sku = d.sku || null;
  if (d.trackStock !== undefined) r.track_stock = d.trackStock;
  if (d.lowStockThreshold !== undefined) r.low_stock_threshold = d.lowStockThreshold;
  if (d.allowNegativeStock !== undefined) r.allow_negative_stock = d.allowNegativeStock;
  if (d.collection !== undefined) r.collection = d.collection || null;
  if (d.trackBatches !== undefined) r.track_batches = d.trackBatches;
  if (d.rxOnly !== undefined) r.rx_only = d.rxOnly;
  if (d.imageUrl !== undefined) { r.image_url = d.imageUrl || null; r.image_path = null; }
  return r;
};

@Injectable()
export class ProductsService {
  private readonly env = loadEnv();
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
    if (term) query = query.or(ilikeAny(['name', 'name_ar', 'sku', 'variant_label', 'collection'], term));
    const col = q.collection?.trim();
    if (col) query = query.ilike('collection', col.replace(/[\\%_]/g, (c) => `\\${c}`));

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
    const today = businessToday();
    const days = Array.from({ length: 30 }, (_, i) => addDays(today, i - 29));
    const [products, movements] = await Promise.all([
      this.pages<InsightRow>((from, to) => db.from('products')
        .select('id, name, name_ar, parent_id, variant_label, collection, unit, unit_price, cost_price, track_stock, stock_qty, low_stock_threshold, times_sold, total_qty, total_revenue, last_sold_at, is_active')
        .eq('business_id', businessId).order('id').range(from, to)),
      this.pages<MovementRow>((from, to) => db.from('stock_movements').select('qty_change, reason, created_at')
        .eq('business_id', businessId).gte('created_at', `${addDays(days[0], -1)}T00:00:00Z`).order('id').range(from, to)),
    ]);

    const rows = sellable(products);
    const withMargin = rows.map((p) => {
      const margin = p.cost_price != null ? Number(p.unit_price) - Number(p.cost_price) : null;
      const marginPct = margin != null && Number(p.unit_price) > 0 ? (margin / Number(p.unit_price)) * 100 : null;
      return { ...p, unit_margin: margin, margin_pct: marginPct != null ? Number(marginPct.toFixed(1)) : null };
    });

    const sold = withMargin.filter((p) => Number(p.times_sold) > 0);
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
        units: sold.reduce((s, p) => s + Number(p.total_qty), 0),
        revenue: sold.reduce((s, p) => s + Number(p.total_revenue), 0),
      },
      bestSellers: byRevenue.slice(0, 8),
      marginLeaders: byMargin.slice(0, 5),
      slowMovers: slowMovers.slice(0, 5),
      missingCost: withMargin.filter((p) => p.cost_price == null && Number(p.times_sold) > 0).slice(0, 10),
      // Archived items keep their past sales above, but are no longer stock.
      stock: stockSummary(products.filter((p) => p.is_active !== false)),
      movement: movementTrend(movements, days),
    };
  }

  /** Every row of a query, past PostgREST's 1,000-row page. */
  private async pages<T>(query: (from: number, to: number) => PromiseLike<{ data: unknown; error: any }>): Promise<T[]> {
    const out: T[] = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await query(from, from + 999);
      if (error) throw dbError(error);
      const page = (data ?? []) as T[];
      out.push(...page);
      if (page.length < 1000) return out;
    }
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
    // Sizes/colours carry their style's name: keep them in step.
    if (dto.name !== undefined || dto.nameAr !== undefined || dto.collection !== undefined) {
      const names: Record<string, unknown> = {};
      if (dto.name !== undefined) names.name = dto.name;
      if (dto.nameAr !== undefined) names.name_ar = dto.nameAr;
      if (dto.collection !== undefined) names.collection = dto.collection || null;
      const { error: e2 } = await db.from('products').update(names).eq('business_id', businessId).eq('parent_id', id);
      if (e2) throw dbError(e2);
    }
    return data;
  }

  /**
   * Sizes/colours of a style. Each is an ordinary product (own barcode, price
   * and stock), so the till, stock, invoices, returns and reports need nothing
   * special. The style itself stops counting stock: its variants do.
   */
  async createVariants(token: string, businessId: string, id: string, dto: CreateVariantsDto) {
    const db = this.supabase.forUser(token);
    const style = await this.findOne(token, businessId, id);
    if (style.parent_id) throw new BadRequestException('This is already a size or colour. Add sizes to its style instead.');
    if (style.track_stock && Number(style.stock_qty) > 0) {
      throw new ConflictException(`${style.name} has ${style.stock_qty} in stock without a size. Set its count to 0 first (Orders → Stock), then add sizes.`);
    }
    const labels = dto.variants.map((v) => v.label.trim().toLowerCase());
    if (new Set(labels).size !== labels.length) throw new BadRequestException('Each size or colour must be listed once.');
    const codes = dto.variants.map((v) => v.sku?.trim()).filter((c): c is string => !!c);
    if (new Set(codes.map((c) => c.toLowerCase())).size !== codes.length) throw new BadRequestException('Each barcode must be different.');
    for (const c of codes) await this.assertCodeFree(token, businessId, c);

    const rows = dto.variants.map((v) => ({
      business_id: businessId, parent_id: id, variant_label: v.label.trim(),
      name: style.name, name_ar: style.name_ar, unit: style.unit, unit_price: v.unitPrice ?? style.unit_price,
      cost_price: style.cost_price, vat_rate: style.vat_rate, is_active: true, sku: v.sku?.trim() || null,
      track_stock: true, low_stock_threshold: style.low_stock_threshold, allow_negative_stock: style.allow_negative_stock ?? false,
      collection: style.collection ?? null, image_url: style.image_url ?? null,
    }));
    const { data: made, error } = await db.from('products').insert(rows).select('*');
    if (error) {
      if (error.code === '23505') throw new ConflictException('One of these sizes or colours already exists for this product.');
      throw dbError(error);
    }
    const { error: e2 } = await db.from('products').update({ track_stock: false }).eq('business_id', businessId).eq('id', id);
    if (e2) throw dbError(e2);

    const opening = (made ?? []).map((p: any) => {
      const qty = dto.variants.find((v) => v.label.trim().toLowerCase() === String(p.variant_label).toLowerCase())?.openingStock ?? 0;
      return { business_id: businessId, product_id: p.id, qty_change: qty, reason: 'purchase', note: 'Opening stock' };
    }).filter((m) => m.qty_change > 0);
    if (opening.length) {
      const { error: e3 } = await db.from('stock_movements').insert(opening);
      if (e3) throw dbError(e3);
    }
    const { data: fresh, error: e4 } = await db.from('products').select('*').eq('business_id', businessId).eq('parent_id', id).order('created_at');
    if (e4) throw dbError(e4);
    return fresh ?? [];
  }

  /**
   * A product that already appears on invoices is archived (hidden from
   * pickers, kept for sales history); an unused one is deleted.
   */
  async remove(token: string, businessId: string, id: string) {
    const db = this.supabase.forUser(token);
    await this.findOne(token, businessId, id);
    // A style goes with its sizes/colours, each archived or deleted by the same rule.
    const { data: kids, error: ek } = await db.from('products').select('id').eq('business_id', businessId).eq('parent_id', id);
    if (ek) throw dbError(ek);
    let kept = false;
    for (const k of kids ?? []) kept = !(await this.remove(token, businessId, k.id)).deleted || kept;
    if (kept) {
      const { error } = await db.from('products').update({ is_active: false }).eq('business_id', businessId).eq('id', id);
      if (error) throw dbError(error);
      return { id, deleted: false, archived: true };
    }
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

  // ── Batches & expiry (pharmacy) ─────────────────────────────────────────

  /** Batches that still have stock, earliest expiry first, with their product. */
  async listBatches(token: string, businessId: string, q: ListBatchesDto) {
    let query = this.supabase.forUser(token).from('product_batches')
      .select('id, product_id, batch_no, expiry_date, qty_received, qty_left, cost_price, created_at, product:products(id, name, name_ar, sku, variant_label, collection, image_url, rx_only)')
      .eq('business_id', businessId).gt('qty_left', 0)
      .order('expiry_date').order('created_at').limit(500);
    if (q.productId) query = query.eq('product_id', q.productId);
    if (q.within !== undefined) {
      const until = new Date(Date.now() + q.within * 86_400_000).toISOString().slice(0, 10);
      query = query.lte('expiry_date', until);
    }
    const { data, error } = await query;
    if (error) throw dbError(error);
    return data ?? [];
  }

  /** Received stock with batch numbers and expiry dates; the database checks the caller may record stock. */
  async receiveBatches(token: string, businessId: string, dto: ReceiveBatchesDto) {
    const items = dto.items.map((i) => ({
      product_id: i.productId, qty: i.qty, expiry: i.expiry.slice(0, 10),
      ...(i.batchNo ? { batch_no: i.batchNo } : {}), ...(i.cost !== undefined ? { cost: i.cost } : {}), ...(i.note ? { note: i.note } : {}),
    }));
    const { data, error } = await this.supabase.forUser(token).rpc('batch_receive', { p_business: businessId, p_items: items });
    if (error) throw dbError(error);
    return data;
  }

  async writeOffBatch(token: string, businessId: string, batchId: string, dto: WriteOffBatchDto) {
    const { data, error } = await this.supabase.forUser(token).rpc('batch_write_off', {
      p_business: businessId, p_batch: batchId, p_qty: dto.qty ?? null, p_note: dto.note ?? null,
    });
    if (error) throw dbError(error);
    return data;
  }

  // ── Photos ────────────────────────────────────────────────────────────────

  private imagePublicUrl(path: string) {
    return `${this.env.SUPABASE_URL.replace(/\/$/, '')}/storage/v1/object/public/${IMAGE_BUCKET}/${path}`;
  }

  /** Remove a stored photo unless another product (a style and its size) still shows it. */
  private async dropImage(token: string, businessId: string, path: string | null | undefined) {
    if (!path) return;
    const db = this.supabase.forUser(token);
    const { count } = await db.from('products').select('id', { count: 'exact', head: true })
      .eq('business_id', businessId).eq('image_path', path);
    if ((count ?? 0) > 0) return;
    await db.storage.from(IMAGE_BUCKET).remove([path]); // best effort: an orphaned photo is harmless
  }

  /**
   * A short-lived signed URL the web PUTs the photo to. The path starts with the
   * business id, which the bucket policy checks (owner/admin/accountant only).
   */
  async imageUploadUrl(token: string, businessId: string, id: string, dto: ImageUploadUrlDto) {
    await this.findOne(token, businessId, id);
    const storagePath = `${businessId}/${id}-${Date.now()}.${IMAGE_EXT[dto.contentType]}`;
    const { data, error } = await this.supabase.forUser(token).storage.from(IMAGE_BUCKET).createSignedUploadUrl(storagePath);
    if (error || !data) throw new BadRequestException('Could not start the photo upload. Try again.');
    return { signedUrl: data.signedUrl, storagePath };
  }

  /** After the upload: show it on the product (and on its style, if the style has none yet). */
  async imageComplete(token: string, businessId: string, id: string, dto: ImageCompleteDto) {
    if (!dto.storagePath.startsWith(`${businessId}/`) || dto.storagePath.includes('..')) {
      throw new BadRequestException('That photo does not belong to this business.');
    }
    const before = await this.findOne(token, businessId, id);
    const db = this.supabase.forUser(token);
    const image = { image_url: this.imagePublicUrl(dto.storagePath), image_path: dto.storagePath };
    const { data, error } = await db.from('products').update(image).eq('business_id', businessId).eq('id', id).select('*').maybeSingle();
    if (error) throw dbError(error);
    if (!data) throw new NotFoundException('Product not found.');
    if (before.parent_id) {
      const { error: e2 } = await db.from('products').update(image)
        .eq('business_id', businessId).eq('id', before.parent_id).is('image_url', null);
      if (e2) throw dbError(e2);
    }
    if (before.image_path !== dto.storagePath) await this.dropImage(token, businessId, before.image_path);
    return data;
  }

  /**
   * A photo that lives on another website (an import sheet's link, a pasted
   * address). The app only shows photos from its own storage, so the photo is
   * copied there once and every product that carries the link gets the copy.
   * Only a link already saved on this business's products is fetched.
   */
  async imageFromLink(token: string, businessId: string, url: string) {
    const db = this.supabase.forUser(token);
    const { data: users, error } = await db.from('products').select('id').eq('business_id', businessId).eq('image_url', url).limit(1);
    if (error) throw dbError(error);
    if (!users?.length) throw new NotFoundException('No product uses that photo link.');

    let photo: Awaited<ReturnType<typeof fetchPhoto>>;
    try { photo = await fetchPhoto(url); }
    catch (e) {
      const known = e instanceof UnsafeUrlError;
      throw new BadRequestException({ code: known ? e.code : 'photo_unreachable', message: known ? e.message : 'That website did not send the photo.' });
    }
    const path = `${businessId}/${users[0].id}-${Date.now()}.${IMAGE_EXT[photo.type]}`;
    const { error: upErr } = await db.storage.from(IMAGE_BUCKET).upload(path, photo.bytes, { contentType: photo.type });
    if (upErr) throw new BadRequestException({ code: 'photo_failed', message: 'Could not save the photo. Try again.' });
    const image = { image_url: this.imagePublicUrl(path), image_path: path };
    const { data, error: e2 } = await db.from('products').update(image).eq('business_id', businessId).eq('image_url', url).select('id');
    if (e2) throw dbError(e2);
    return { image_url: image.image_url, products: data?.length ?? 0 };
  }

  async removeImage(token: string, businessId: string, id: string) {
    const before = await this.findOne(token, businessId, id);
    const { data, error } = await this.supabase.forUser(token).from('products')
      .update({ image_url: null, image_path: null }).eq('business_id', businessId).eq('id', id).select('*').maybeSingle();
    if (error) throw dbError(error);
    await this.dropImage(token, businessId, before.image_path);
    return data;
  }

  // ── Import ────────────────────────────────────────────────────────────────

  /** Every product of the business (paged past PostgREST's row cap), for import checks. */
  private async everything(token: string, businessId: string): Promise<ExistingProduct[]> {
    const db = this.supabase.forUser(token);
    const out: ExistingProduct[] = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await db.from('products')
        .select('id, name, parent_id, variant_label, sku, track_stock, stock_qty, is_active')
        .eq('business_id', businessId).order('created_at').range(from, from + 999);
      if (error) throw dbError(error);
      out.push(...((data ?? []) as ExistingProduct[]));
      if (!data || data.length < 1000) return out;
    }
  }

  /**
   * Insert rows in one go; if the batch fails, retry one by one so a single bad
   * row is reported and the rest still go in. Returns inserted rows by index.
   */
  private async insertEach(token: string, rows: Record<string, unknown>[]) {
    const db = this.supabase.forUser(token);
    const made: ({ id: string } | null)[] = rows.map(() => null);
    const errors: (string | null)[] = rows.map(() => null);
    if (!rows.length) return { made, errors };
    const { data, error } = await db.from('products').insert(rows).select('id');
    if (!error && data && data.length === rows.length) {
      data.forEach((d: any, i: number) => { made[i] = { id: d.id }; });
      return { made, errors };
    }
    // Postgres returns a multi-row insert in order, but only trust a clean batch.
    for (let i = 0; i < rows.length; i++) {
      const { data: one, error: e } = await db.from('products').insert(rows[i]).select('id').single();
      if (e || !one) errors[i] = e ? dbError(e).message : 'Not saved.';
      else made[i] = { id: (one as any).id };
    }
    return { made, errors };
  }

  /**
   * Bring in a sheet of products (Excel/CSV read by the web). Each row stands
   * alone: bad rows come back with their row number and reason, good rows are
   * created. Rows sharing a name with a size/colour become a style and its
   * sizes. Opening stock goes through the stock ledger like any purchase.
   */
  async importRows(token: string, businessId: string, dto: ImportProductsDto) {
    const failed: ImportIssue[] = [];
    const warnings: ImportIssue[] = [];
    const clean: CleanRow[] = [];
    for (const r of dto.rows) {
      const c = cleanRow(r);
      if ('error' in c) failed.push(c.error);
      else { clean.push(c.ok); warnings.push(...c.warnings); }
    }
    const plan = planImport(clean, await this.everything(token, businessId));
    failed.push(...plan.failed);

    const db = this.supabase.forUser(token);
    const created: { row: number; id: string; name: string; label: string | null; styleId: string | null }[] = [];
    const base = (r: CleanRow) => ({
      business_id: businessId, name: r.name, name_ar: r.nameAr, unit: r.unit, unit_price: r.price, cost_price: r.cost,
      sku: r.sku, collection: r.collection, image_url: r.imageUrl, track_stock: true, is_active: true,
      rx_only: r.rx, track_batches: !!r.expiry, vat_rate: r.vat,
    });
    const record = (r: CleanRow, made: { id: string } | null, err: string | null, styleId: string | null) => {
      if (made) created.push({ row: r.row, id: made.id, name: r.name, label: r.label, styleId });
      else failed.push({ row: r.row, name: r.name, code: 'save_failed', detail: err ?? undefined });
    };

    // Plain products.
    const singles = await this.insertEach(token, plan.singles.map(base));
    plan.singles.forEach((r, i) => record(r, singles.made[i], singles.errors[i], null));

    // Styles: new ones are made first (no stock of their own), then their sizes.
    const fresh = plan.styles.filter((s) => !s.existingId);
    const styleRows = fresh.map((s) => {
      const first = s.rows[0];
      return {
        business_id: businessId, name: first.name, name_ar: s.rows.find((r) => r.nameAr)?.nameAr ?? null, unit: first.unit,
        unit_price: Math.min(...s.rows.map((r) => r.price)), cost_price: first.cost, vat_rate: first.vat,
        collection: s.rows.find((r) => r.collection)?.collection ?? null,
        image_url: s.rows.find((r) => r.imageUrl)?.imageUrl ?? null, track_stock: false, is_active: true,
      };
    });
    const madeStyles = await this.insertEach(token, styleRows);
    const styleIds = new Map<StylePlan, string>();
    fresh.forEach((s, i) => {
      if (madeStyles.made[i]) styleIds.set(s, madeStyles.made[i]!.id);
      else for (const r of s.rows) failed.push({ row: r.row, name: r.name, code: 'save_failed', detail: madeStyles.errors[i] ?? undefined });
    });
    for (const s of plan.styles.filter((x) => x.existingId)) {
      styleIds.set(s, s.existingId!);
      const { error } = await db.from('products').update({ track_stock: false }).eq('business_id', businessId).eq('id', s.existingId!);
      if (error) throw dbError(error);
    }

    const sized = plan.styles.filter((s) => styleIds.has(s)).flatMap((s) => s.rows.map((r) => ({ s, r })));
    const variants = await this.insertEach(token, sized.map(({ s, r }) => ({
      ...base(r), name: s.name, parent_id: styleIds.get(s)!, variant_label: r.label,
    })));
    sized.forEach(({ s, r }, i) => record(r, variants.made[i], variants.errors[i], styleIds.get(s)!));

    // A new style none of whose sizes went in would sell as an empty product: take it back.
    for (const s of fresh) {
      const id = styleIds.get(s);
      if (id && !created.some((c) => c.styleId === id)) await db.from('products').delete().eq('business_id', businessId).eq('id', id);
    }

    // Opening stock through the ledger (the trigger moves stock_qty). Rows with an
    // expiry date go in as a batch; an already-expired one isn't counted in.
    const byRow = new Map(clean.map((r) => [r.row, r]));
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });
    const withStock = created.map((c) => ({ c, src: byRow.get(c.row)!, qty: byRow.get(c.row)?.stock ?? 0 })).filter((x) => x.qty > 0);
    const batched = withStock.filter((x) => x.src.expiry);
    const opening = withStock.filter((x) => !x.src.expiry);
    const dated = batched.filter((x) => {
      if (x.src.expiry! >= today) return true;
      warnings.push({ row: x.c.row, name: x.c.name, code: 'expiry_passed', detail: x.src.expiry! });
      return false;
    });
    const item = (x: (typeof dated)[number]) => ({
      product_id: x.c.id, qty: x.qty, expiry: x.src.expiry, ...(x.src.batchNo ? { batch_no: x.src.batchNo } : {}),
      ...(x.src.cost != null ? { cost: x.src.cost } : {}), note: 'Opening stock (import)',
    });
    for (let i = 0; i < dated.length; i += 500) {
      const part = dated.slice(i, i + 500);
      const { error } = await db.rpc('batch_receive', { p_business: businessId, p_items: part.map(item) });
      if (!error) continue;
      // One bad batch fails the call: retry one by one so the rest still count.
      for (const x of part) {
        const { error: e1 } = await db.rpc('batch_receive', { p_business: businessId, p_items: [item(x)] });
        if (e1) warnings.push({ row: x.c.row, name: x.c.name, code: 'stock_not_saved' });
      }
    }
    if (opening.length) {
      const { error } = await db.from('stock_movements').insert(opening.map(({ c, qty }) => ({
        business_id: businessId, product_id: c.id, qty_change: qty, reason: 'purchase', note: 'Opening stock (import)',
      })));
      if (error) for (const { c } of opening) warnings.push({ row: c.row, name: c.name, code: 'stock_not_saved' });
    }

    const byRowNo = (a: { row: number }, b: { row: number }) => a.row - b.row;
    return { created: created.sort(byRowNo), failed: failed.sort(byRowNo), warnings: warnings.sort(byRowNo) };
  }
}
