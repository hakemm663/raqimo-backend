import { Body, Controller, Get, Headers, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { BillingService } from './billing.service';
import { PaymobService } from './paymob.service';
import { StartCheckoutDto } from './billing.dto';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';

@ApiTags('billing')
@ApiBearerAuth('supabase-jwt')
@Controller('billing')
export class BillingController {
  constructor(
    private readonly billing: BillingService,
    private readonly paymob: PaymobService,
  ) {}

  @ApiOperation({ summary: 'List available subscription plans (public, no auth required)' })
  @ApiOkResponse({ description: 'Array of plan objects with pricing and limits' })
  @Public()
  @Get('plans')
  plans() { return this.billing.plans(); }

  @ApiOperation({ summary: 'Get the current subscription for the authenticated business' })
  @ApiHeader({ name: 'X-Business-Id', description: 'Target business (UUID).', required: true })
  @ApiOkResponse({ description: 'Subscription record (defaults to free plan if none found)' })
  @Get('subscription')
  @UseGuards(BusinessScopeGuard)
  current(@CurrentUser() u: AuthUser, @BusinessId() b: string) {
    return this.billing.current(u.accessToken, b);
  }

  @ApiOperation({ summary: 'Current plan + available modules + limitations — drives feature gating in the UI (roles: owner, admin)' })
  @ApiHeader({ name: 'X-Business-Id', description: 'Target business (UUID).', required: true })
  @Get('access')
  @UseGuards(BusinessScopeGuard)
  @Roles('owner', 'admin')
  access(@CurrentUser() u: AuthUser, @BusinessId() b: string) {
    return this.billing.access(u.accessToken, b);
  }

  @ApiOperation({ summary: 'Start a Paymob checkout session for a paid plan (roles: owner, admin)' })
  @ApiHeader({ name: 'X-Business-Id', description: 'Target business (UUID).', required: true })
  @ApiOkResponse({ description: 'Checkout URL and client secret to redirect the user' })
  @ApiBadRequestResponse({ description: 'Unknown plan or free plan selected' })
  @Post('checkout')
  @UseGuards(BusinessScopeGuard)
  @Roles('owner', 'admin')
  checkout(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: StartCheckoutDto) {
    return this.billing.startCheckout(u, b, dto);
  }

  @ApiOperation({ summary: 'Where a checkout stands: pending, paid or failed (roles: owner, admin)' })
  @ApiHeader({ name: 'X-Business-Id', description: 'Target business (UUID).', required: true })
  @Get('checkout/:merchantOrderId')
  @UseGuards(BusinessScopeGuard)
  @Roles('owner', 'admin')
  checkoutStatus(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('merchantOrderId') id: string) {
    return this.billing.checkoutStatus(u.accessToken, b, id);
  }

  @ApiOperation({ summary: 'Recent subscription payments, paid and failed (roles: owner, admin)' })
  @ApiHeader({ name: 'X-Business-Id', description: 'Target business (UUID).', required: true })
  @Get('payments')
  @UseGuards(BusinessScopeGuard)
  @Roles('owner', 'admin')
  payments(@CurrentUser() u: AuthUser, @BusinessId() b: string) {
    return this.billing.payments(u.accessToken, b);
  }

  @ApiOperation({ summary: 'Cancel the current subscription at period end (roles: owner, admin)' })
  @ApiHeader({ name: 'X-Business-Id', description: 'Target business (UUID).', required: true })
  @ApiOkResponse({ description: 'Updated subscription with cancel_at_period_end: true' })
  @Post('cancel')
  @UseGuards(BusinessScopeGuard)
  @Roles('owner', 'admin')
  cancel(@CurrentUser() u: AuthUser, @BusinessId() b: string) {
    return this.billing.cancel(u.accessToken, b);
  }

  /**
   * Paymob transaction callback.
   *
   * Public by necessity — Paymob has no session with us. The HMAC is the only
   * thing standing between this endpoint and anyone marking their own
   * subscription paid, so it is verified before a single field is read.
   */
  @ApiOperation({ summary: 'Paymob payment callback webhook (public — HMAC-verified internally)' })
  @ApiOkResponse({ description: 'Webhook acknowledged' })
  @Public()
  @Post('webhook/paymob')
  @HttpCode(200)
  async webhook(@Req() req: any, @Headers('hmac') headerHmac: string, @Body() body: any) {
    const hmac = req.query?.hmac ?? headerHmac;
    this.paymob.verifyCallback(body?.obj ?? body, hmac);
    return this.billing.applyCallback(body);
  }
}
