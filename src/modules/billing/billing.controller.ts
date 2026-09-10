import { Body, Controller, Get, Headers, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import { BillingService } from './billing.service';
import { PaymobService } from './paymob.service';
import { StartCheckoutDto } from './billing.dto';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';
import { Public } from '../../common/decorators/public.decorator';

@Controller('billing')
export class BillingController {
  constructor(
    private readonly billing: BillingService,
    private readonly paymob: PaymobService,
  ) {}

  @Public()
  @Get('plans')
  plans() { return this.billing.plans(); }

  @Get('subscription')
  @UseGuards(BusinessScopeGuard)
  current(@CurrentUser() u: AuthUser, @BusinessId() b: string) {
    return this.billing.current(u.accessToken, b);
  }

  @Post('checkout')
  @UseGuards(BusinessScopeGuard)
  checkout(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: StartCheckoutDto) {
    return this.billing.startCheckout(u, b, dto);
  }

  @Post('cancel')
  @UseGuards(BusinessScopeGuard)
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
  @Public()
  @Post('webhook/paymob')
  @HttpCode(200)
  async webhook(@Req() req: any, @Headers('hmac') headerHmac: string, @Body() body: any) {
    const hmac = req.query?.hmac ?? headerHmac;
    this.paymob.verifyCallback(body?.obj ?? body, hmac);
    return this.billing.applyCallback(body);
  }
}
