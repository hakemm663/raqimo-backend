import { UseInterceptors } from '@nestjs/common';
import { PushFlushInterceptor } from '../notifications/push-flush.interceptor';
import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';
import { CommerceService } from './commerce.service';
import {
  CreateOrderDto, ListOrdersDto, ListStockDto, OrderInvoiceDto, OrderStatusDto, StockMovementDto, UpdateOrderDto,
} from './commerce.dto';

const ID = new ParseUUIDPipe();

/** Orders (POS / social / manual) and stock. Read: everyone but couriers. Sell: owner, admin, sales, staff. */
@ApiTags('commerce')
@ApiBearerAuth('supabase-jwt')
@ApiHeader({ name: 'X-Business-Id', required: true })
@Controller('commerce')
@UseGuards(BusinessScopeGuard)
@UseInterceptors(PushFlushInterceptor)
@Roles('viewer', 'sales', 'staff')
export class CommerceController {
  constructor(private readonly commerce: CommerceService) {}

  @ApiOperation({ summary: 'List orders (filter by status, channel, customer, date range)' })
  @Get('orders') list(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() q: ListOrdersDto) {
    return this.commerce.listOrders(u.accessToken, b, q);
  }
  @Get('orders/:id') get(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) {
    return this.commerce.getOrder(u.accessToken, b, id);
  }
  @ApiOperation({ summary: 'Create an order with items. Live orders take tracked items out of stock.' })
  @Roles('admin', 'sales', 'staff')
  @Post('orders') create(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: CreateOrderDto) {
    return this.commerce.createOrder(u.accessToken, b, dto);
  }
  @Roles('admin', 'sales', 'staff')
  @Patch('orders/:id') update(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: UpdateOrderDto) {
    return this.commerce.updateOrder(u.accessToken, b, id, dto);
  }
  @ApiOperation({ summary: 'Move an order: draft → confirmed → fulfilling → ready → dispatched → delivered, or cancelled (returns stock)' })
  @Roles('admin', 'sales', 'staff')
  @Post('orders/:id/status') status(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: OrderStatusDto) {
    return this.commerce.setStatus(u.accessToken, b, id, dto);
  }
  @ApiOperation({ summary: 'Checkout: create the invoice for an order; mode=paid_now records the payment (POS)' })
  @Roles('accountant', 'sales', 'staff')
  @Post('orders/:id/checkout') checkout(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: OrderInvoiceDto) {
    return this.commerce.invoiceOrder(u.accessToken, b, id, dto);
  }

  @ApiOperation({ summary: 'Stock ledger (every in/out movement)' })
  @Get('stock/movements') stock(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() q: ListStockDto) {
    return this.commerce.listStock(u.accessToken, b, q);
  }
  @ApiOperation({ summary: 'Record a purchase, return or adjustment' })
  @Roles('admin', 'staff')
  @Post('stock/movements') addStock(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: StockMovementDto) {
    return this.commerce.addStock(u.accessToken, b, dto);
  }
  @ApiOperation({ summary: 'Tracked products at or below their reorder point' })
  @Get('stock/low') low(@CurrentUser() u: AuthUser, @BusinessId() b: string) {
    return this.commerce.lowStock(u.accessToken, b);
  }
}
