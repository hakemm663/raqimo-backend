import { UseInterceptors } from '@nestjs/common';
import { PushFlushInterceptor } from '../notifications/push-flush.interceptor';
import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';
import { DeliveriesService } from './deliveries.service';
import {
  AssignCourierDto, CreateDeliveryDto, CustomerPinDto, DeliveryProgressDto, ListDeliveriesDto, LocationPingDto, UpdateDeliveryDto,
} from './deliveries.dto';

const ID = new ParseUUIDPipe();

@ApiTags('deliveries')
@ApiBearerAuth('supabase-jwt')
@ApiHeader({ name: 'X-Business-Id', required: true })
@Controller('deliveries')
@UseGuards(BusinessScopeGuard)
@UseInterceptors(PushFlushInterceptor)
@Roles('viewer', 'sales', 'staff', 'courier')
export class DeliveriesController {
  constructor(private readonly deliveries: DeliveriesService) {}

  @ApiOperation({ summary: 'List deliveries. Couriers only ever see their own. state=active|done|all, courier=me' })
  @Get() list(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() q: ListDeliveriesDto) {
    return this.deliveries.list(u.accessToken, u.id, b, q);
  }
  @Get(':id') get(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) {
    return this.deliveries.get(u.accessToken, b, id);
  }
  @ApiOperation({ summary: 'Dispatch a delivery (fills recipient from the order/customer; returns the tracking link)' })
  @Roles('admin', 'sales', 'staff')
  @Post() create(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: CreateDeliveryDto) {
    return this.deliveries.create(u.accessToken, b, dto);
  }
  @Roles('admin', 'sales', 'staff')
  @Patch(':id') update(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: UpdateDeliveryDto) {
    return this.deliveries.update(u.accessToken, b, id, dto);
  }
  @Roles('admin', 'sales', 'staff')
  @Post(':id/assign') assign(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: AssignCourierDto) {
    return this.deliveries.assign(u.accessToken, b, id, dto);
  }
  @ApiOperation({ summary: 'Courier progress: picked_up → in_transit → delivered / failed (with proof or reason)' })
  @Roles('admin', 'sales', 'staff', 'courier')
  @Post(':id/progress') progress(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: DeliveryProgressDto) {
    return this.deliveries.progress(u.accessToken, b, id, dto);
  }
  @ApiOperation({ summary: 'Courier GPS ping (every ~15–30 s while on the road)' })
  @Roles('admin', 'courier')
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @Post(':id/location') ping(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: LocationPingDto) {
    return this.deliveries.ping(u.accessToken, b, id, dto);
  }
}

/**
 * Customer-facing tracking (no sign-in): status, ETA, the shop, the drop-off and
 * the courier's live position while on the way. The customer can share their
 * exact location so the courier and the ETA use it.
 */
@ApiTags('public')
@Controller('public/track')
export class PublicTrackingController {
  constructor(private readonly deliveries: DeliveriesService) {}

  @Public()
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Get(':token') track(@Param('token') token: string) {
    return this.deliveries.track(token);
  }

  @ApiOperation({ summary: "Customer shares their exact drop-off location (until the delivery is closed)" })
  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post(':token/location') pin(@Param('token') token: string, @Body() dto: CustomerPinDto) {
    return this.deliveries.setCustomerPin(token, dto);
  }
}
