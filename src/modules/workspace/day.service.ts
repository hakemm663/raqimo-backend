import { Injectable, Logger } from '@nestjs/common';
import type { BusinessRole } from '../../common/decorators/roles.decorator';
import { businessToday } from '../../common/time/business-date';
import { CommerceService } from '../commerce/commerce.service';
import { DeliveriesService } from '../deliveries/deliveries.service';
import { HrService } from '../hr/hr.service';
import { AttentionService } from '../notifications/attention.service';
import { ReportsService } from '../reports/reports.service';
import { ACTIONS, TILES, actionsFor, isEmployee, nextStop, tilesFor, wordsFor } from './workspace.day';
import { WorkspaceService } from './workspace.service';

/**
 * The first screen of the app in one call: this person's tiles, buttons, what
 * needs them, and (for employees) where they stand right now. Every part is read
 * under the caller's JWT and stands alone: a part that fails is listed in
 * `missing`, never shown as zero and never takes the screen down.
 */
@Injectable()
export class DayService {
  private readonly logger = new Logger(DayService.name);

  constructor(
    private readonly ws: WorkspaceService, private readonly reports: ReportsService, private readonly attention: AttentionService,
    private readonly hr: HrService, private readonly deliveries: DeliveriesService, private readonly commerce: CommerceService,
  ) {}

  async day(token: string, userId: string, b: string, role: BusinessRole) {
    const { type, modules, currency } = await this.ws.shape(token, b, role);
    const tiles = tilesFor(type, role, modules);
    const missing: string[] = [];
    const part = async <T>(name: string, wanted: boolean, run: () => PromiseLike<T>): Promise<T | null> => {
      if (!wanted) return null;
      try { return await run(); } catch (e) {
        this.logger.warn(`day: ${name} failed: ${(e as Error).message}`);
        missing.push(name);
        return null;
      }
    };
    const employee = isEmployee(role);
    const [money, counters, next, clock, stops, till] = await Promise.all([
      part('money', tiles.some((t) => TILES[t].money), () => this.reports.home(token, b, ReportsService.resolveHomePeriod('today'))),
      part('counters', tiles.some((t) => TILES[t].counter), () => this.ws.today(token, userId, b, role)),
      part('next', !employee, () => this.attention.list(token, b)),
      part('clock', employee, () => this.hr.today(token, userId, b)),
      part('stops', role === 'courier', () => this.deliveries.list(token, userId, b, { courier: 'me', state: 'active', limit: 50 })),
      part('till', employee && modules.includes('pos') && role === 'cashier', async () => this.commerce.currentShift(token, b)),
    ]);
    const stop = stops ? nextStop(stops.data as any[]) : null;
    return {
      date: businessToday(),
      businessType: type, role, currency: money?.currency_code ?? currency,
      words: wordsFor(type),
      tiles: tiles.flatMap((id) => {
        const t = TILES[id];
        const value = t.money ? money?.[t.money] : counters?.[t.counter!];
        return value == null ? [] : [{ id, label: t.label, value: Number(value), kind: t.money ? 'money' as const : 'count' as const, route: t.route }];
      }),
      actions: actionsFor(type, role, modules).map((id) => ({ id, label: ACTIONS[id].label })),
      next: next ?? [],
      now: employee ? {
        clock: clock ? { state: clock.state, onBreak: !!clock.currentBreak, shift: clock.shift, workMode: clock.workMode } : null,
        task: clock?.tasks?.now?.[0] ?? null,
        stop: stop ? {
          id: stop.id, status: stop.status, name: stop.recipient_name ?? null, phone: stop.recipient_phone ?? null,
          address: stop.address ?? null, city: stop.city ?? null, lat: stop.dest_lat ?? null, lng: stop.dest_lng ?? null,
          etaMinutes: stop.eta_minutes ?? null, left: stops!.data.length,
        } : null,
        till: till ?? null,
      } : null,
      missing,
    };
  }
}
