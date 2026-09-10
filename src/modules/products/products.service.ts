import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { CreateProductDto, ListProductsDto, UpdateProductDto } from './products.dto';

const toRow = (d: Partial<CreateProductDto>) => {
  const r: Record<string, unknown> = {};
  if (d.name !== undefined) r.name = d.name;
  if (d.nameAr !== undefined) r.name_ar = d.nameAr;
  if (d.unit !== undefined) r.unit = d.unit;
  if (d.unitPrice !== undefined) r.unit_price = d.unitPrice;
  if (d.vatRate !== undefined) r.vat_rate = d.vatRate;
  if (d.isActive !== undefined) r.is_active = d.isActive;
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
    if (q.search) query = query.or(`name.ilike.%${q.search}%,name_ar.ilike.%${q.search}%`);

    const { data, error, count } = await query;
    if (error) throw new BadRequestException(error.message);
    return { data, pagination: { total: count ?? 0, limit, offset } };
  }

  async findOne(token: string, businessId: string, id: string) {
    const db = this.supabase.forUser(token);
    const { data, error } = await db
      .from('products')
      .select('*')
      .eq('business_id', businessId)
      .eq('id', id)
      .maybeSingle();
    if (error) throw new BadRequestException(error.message);
    if (!data) throw new NotFoundException('Product not found.');
    return data;
  }

  async create(token: string, businessId: string, dto: CreateProductDto) {
    const db = this.supabase.forUser(token);
    const { data, error } = await db
      .from('products')
      .insert({ ...toRow(dto), business_id: businessId })
      .select('*')
      .single();
    if (error) throw new BadRequestException(error.message);
    return data;
  }

  async update(token: string, businessId: string, id: string, dto: UpdateProductDto) {
    const db = this.supabase.forUser(token);
    await this.findOne(token, businessId, id);
    const { data, error } = await db
      .from('products')
      .update(toRow(dto))
      .eq('business_id', businessId)
      .eq('id', id)
      .select('*')
      .maybeSingle();
    if (error) throw new BadRequestException(error.message);
    if (!data) throw new NotFoundException('Product not found.');
    return data;
  }

  async remove(token: string, businessId: string, id: string) {
    const db = this.supabase.forUser(token);
    const { error } = await db
      .from('products')
      .delete()
      .eq('business_id', businessId)
      .eq('id', id);
    if (error) throw new BadRequestException(error.message);
    return { id, deleted: true };
  }
}
