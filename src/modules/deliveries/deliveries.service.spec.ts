import { NotFoundException } from '@nestjs/common';
import { DeliveriesService } from './deliveries.service';

const TOKEN = 'a'.repeat(32);

function makeService(rpc: jest.Mock) {
  const supabase = { admin: jest.fn().mockReturnValue({ rpc }), forUser: jest.fn() } as any;
  return new DeliveriesService(supabase, { get: jest.fn() } as any);
}

describe('DeliveriesService — public tracking', () => {
  it('returns the whole trip while on the way', async () => {
    const rpc = jest.fn().mockResolvedValue({
      data: [{
        status: 'in_transit', eta_minutes: 9, last_lat: 30.05, last_lng: 31.24, last_seen_at: '2026-12-16T10:00:00Z',
        delivered_at: null, business_name: 'Nile Shop', dest_lat: 30.06, dest_lng: 31.25, shop_lat: 30.04, shop_lng: 31.23,
        arrived_at: null, courier_name: 'Omar', dest_source: 'customer',
      }],
      error: null,
    });
    const r = await makeService(rpc).track(TOKEN);
    expect(rpc).toHaveBeenCalledWith('public_delivery_status', { p_token: TOKEN });
    expect(r.courier).toEqual({ lat: 30.05, lng: 31.24, seenAt: '2026-12-16T10:00:00Z', name: 'Omar' });
    expect(r.destination).toEqual({ lat: 30.06, lng: 31.25, sharedByCustomer: true });
    expect(r.shop).toEqual({ lat: 30.04, lng: 31.23 });
    expect(r.etaMinutes).toBe(9);
  });

  it('hides positions the database did not return', async () => {
    const rpc = jest.fn().mockResolvedValue({
      data: [{ status: 'delivered', eta_minutes: null, last_lat: null, last_lng: null, dest_lat: null, dest_lng: null, shop_lat: null, shop_lng: null, business_name: 'X' }],
      error: null,
    });
    const r = await makeService(rpc).track(TOKEN);
    expect(r.courier).toBeNull();
    expect(r.destination).toBeNull();
    expect(r.shop).toBeNull();
  });

  it('rejects malformed tokens without touching the database', async () => {
    const rpc = jest.fn();
    await expect(makeService(rpc).track('nope')).rejects.toBeInstanceOf(NotFoundException);
    await expect(makeService(rpc).setCustomerPin('nope', { lat: 30, lng: 31 })).rejects.toBeInstanceOf(NotFoundException);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('saves the customer pin, and refuses once the delivery is closed', async () => {
    const ok = jest.fn().mockResolvedValue({ data: true, error: null });
    await expect(makeService(ok).setCustomerPin(TOKEN, { lat: 30.06, lng: 31.25 })).resolves.toEqual({ saved: true });
    expect(ok).toHaveBeenCalledWith('public_delivery_set_destination', { p_token: TOKEN, p_lat: 30.06, p_lng: 31.25 });
    const closed = jest.fn().mockResolvedValue({ data: false, error: null });
    await expect(makeService(closed).setCustomerPin(TOKEN, { lat: 30, lng: 31 })).rejects.toBeInstanceOf(NotFoundException);
  });
});
