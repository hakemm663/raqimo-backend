import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SupabaseService } from '../../supabase/supabase.service';
import { TableRepo, toColumns } from '../../common/db/table-repo';
import { dbError } from '../../common/db/db-error';
import {
  AssignCourierDto, CreateDeliveryDto, DeliveryProgressDto, ListDeliveriesDto, LocationPingDto, UpdateDeliveryDto,
} from './deliveries.dto';

const COLS = {
  orderId: 'order_id', customerId: 'customer_id', courierUserId: 'courier_user_id', address: 'address', city: 'city',
  destLat: 'dest_lat', destLng: 'dest_lng', recipientName: 'recipient_name', recipientPhone: 'recipient_phone',
  etaMinutes: 'eta_minutes', status: 'status',
} as const;
const SELECT = '*, order:orders(id, order_number, total, currency_code)';

/**
 * Deliveries with live courier GPS. Dispatchers (owner/admin/sales/staff) plan
 * them; a courier sees and moves only their own (RLS + a column guard in SQL).
 */
@Injectable()
export class DeliveriesService {
  constructor(private readonly supabase: SupabaseService, private readonly config: ConfigService) {}

  private repo(t: string, b: string) { return new TableRepo(this.supabase.forUser(t), 'deliveries', b, 'Delivery not found.'); }

  /** The link a customer opens to follow their delivery. */
  private withTrackingUrl<T extends { tracking_token?: string }>(d: T) {
    const base = (this.config.get<string>('APP_PUBLIC_URL') ?? '').replace(/\/$/, '');
    return { ...d, tracking_url: d.tracking_token && base ? `${base}/t/${d.tracking_token}` : null };
  }

  async list(token: string, userId: string, b: string, q: ListDeliveriesDto) {
    // Asking for one status means that status: "delivered" used to be filtered out again as not active.
    const state = q.state ?? (q.status ? 'all' : 'active');
    const page = await this.repo(token, b).list({
      select: SELECT,
      eq: { status: q.status, courier_user_id: q.courier === 'me' ? userId : undefined },
      search: { raw: q.search, columns: ['address', 'city', 'recipient_name'] },
      refine: (x) => state === 'active' ? x.not('status', 'in', '(delivered,cancelled,failed)')
        : state === 'done' ? x.in('status', ['delivered', 'cancelled', 'failed']) : x,
      order: { column: 'updated_at', ascending: false },
      limit: q.limit, offset: q.offset,
    });
    return { ...page, data: page.data.map((d: any) => this.withTrackingUrl(d)) };
  }

  async get(token: string, b: string, id: string) {
    return this.withTrackingUrl(await this.repo(token, b).get(id, SELECT));
  }

  async create(token: string, b: string, dto: CreateDeliveryDto) {
    const row = toColumns(dto, COLS);
    // Fill the card from the order/customer when the dispatcher didn't.
    if (dto.orderId && !dto.customerId) {
      const { data } = await this.supabase.forUser(token).from('orders').select('customer_id').eq('business_id', b).eq('id', dto.orderId).maybeSingle();
      if (data?.customer_id) row.customer_id = data.customer_id;
    }
    const customerId = (row.customer_id as string | undefined) ?? null;
    if (customerId && (!dto.recipientName || !dto.recipientPhone || !dto.address)) {
      const { data: c } = await this.supabase.forUser(token).from('customers').select('name, phone, address')
        .eq('business_id', b).eq('id', customerId).maybeSingle();
      if (c) {
        row.recipient_name ??= c.name;
        row.recipient_phone ??= c.phone;
        row.address ??= c.address;
      }
    }
    row.status = dto.courierUserId ? 'assigned' : 'pending';
    const created = await this.repo(token, b).insert(row, SELECT);
    if (dto.orderId) {
      await this.supabase.forUser(token).from('orders').update({ status: 'dispatched' })
        .eq('business_id', b).eq('id', dto.orderId).in('status', ['confirmed', 'fulfilling', 'ready']);
    }
    return this.withTrackingUrl(created);
  }

  async update(token: string, b: string, id: string, dto: UpdateDeliveryDto) {
    return this.withTrackingUrl(await this.repo(token, b).update(id, toColumns(dto, COLS), SELECT));
  }

  async assign(token: string, b: string, id: string, dto: AssignCourierDto) {
    if (dto.courierUserId) {
      const { data } = await this.supabase.forUser(token).from('business_members').select('role')
        .eq('business_id', b).eq('user_id', dto.courierUserId).maybeSingle();
      if (!data) throw new BadRequestException('That person is not on your team.');
    }
    const current = await this.repo(token, b).get(id, 'status');
    const patch: Record<string, unknown> = { courier_user_id: dto.courierUserId };
    if (['pending', 'assigned'].includes(current.status)) patch.status = dto.courierUserId ? 'assigned' : 'pending';
    return this.withTrackingUrl(await this.repo(token, b).update(id, patch, SELECT));
  }

  /** Courier (or dispatcher) moves the delivery forward. */
  async progress(token: string, b: string, id: string, dto: DeliveryProgressDto) {
    if (dto.status === 'failed' && !dto.failureReason?.trim()) {
      throw new BadRequestException('Tell the business why the delivery failed (no answer, wrong address, …).');
    }
    const patch: Record<string, unknown> = { status: dto.status };
    if (dto.proofNote !== undefined) patch.proof_note = dto.proofNote.trim() || null;
    if (dto.failureReason !== undefined) patch.failure_reason = dto.failureReason.trim() || null;
    if (dto.lat !== undefined && dto.lng !== undefined) { patch.last_lat = dto.lat; patch.last_lng = dto.lng; }
    // Delivered closes the linked order in the database (os_delivery_closes_order).
    return this.withTrackingUrl(await this.repo(token, b).update(id, patch, SELECT));
  }

  async ping(token: string, b: string, id: string, dto: LocationPingDto) {
    const patch: Record<string, unknown> = { last_lat: dto.lat, last_lng: dto.lng };
    if (dto.etaMinutes !== undefined) patch.eta_minutes = dto.etaMinutes;
    const d = await this.repo(token, b).update(id, patch, 'id, status, last_seen_at');
    return { id: d.id, status: d.status, lastSeenAt: d.last_seen_at };
  }

  /** Public, token-addressed tracking page data. Service role (RPC closed to anon/authenticated). */
  async track(tokenStr: string) {
    if (!/^[a-f0-9]{24,64}$/i.test(tokenStr)) throw new NotFoundException('Tracking link not found.');
    const { data, error } = await this.supabase.admin().rpc('public_delivery_status', { p_token: tokenStr });
    if (error) throw dbError(error);
    const row = Array.isArray(data) ? data[0] : data;
    if (!row) throw new NotFoundException('Tracking link not found.');
    return {
      status: row.status,
      etaMinutes: row.eta_minutes,
      courier: row.last_lat != null ? { lat: row.last_lat, lng: row.last_lng, seenAt: row.last_seen_at, name: row.courier_name ?? null } : null,
      destination: row.dest_lat != null ? { lat: row.dest_lat, lng: row.dest_lng, sharedByCustomer: row.dest_source === 'customer' } : null,
      shop: row.shop_lat != null ? { lat: row.shop_lat, lng: row.shop_lng } : null,
      arrivedAt: row.arrived_at ?? null,
      deliveredAt: row.delivered_at,
      businessName: row.business_name,
    };
  }

  /** The customer's own pin from the tracking link. Service role: token-addressed RPC, closed to anon. */
  async setCustomerPin(tokenStr: string, dto: { lat: number; lng: number }) {
    if (!/^[a-f0-9]{24,64}$/i.test(tokenStr)) throw new NotFoundException('Tracking link not found.');
    const { data, error } = await this.supabase.admin()
      .rpc('public_delivery_set_destination', { p_token: tokenStr, p_lat: dto.lat, p_lng: dto.lng });
    if (error) throw dbError(error);
    if (!data) throw new NotFoundException('This delivery can no longer be changed.');
    return { saved: true };
  }
}
