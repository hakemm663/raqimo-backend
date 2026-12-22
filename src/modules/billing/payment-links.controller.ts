import { Body, Controller, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';
import { CreatePaymentLinkDto } from './billing.dto';
import { PaymentLinksService } from './payment-links.service';

/** Card payment links for customer invoices (Paymob, TEST mode only this phase). Creates the link; never sends it. */
@ApiTags('payments')
@ApiBearerAuth('supabase-jwt')
@ApiHeader({ name: 'X-Business-Id', required: true })
@Controller('payments')
@UseGuards(BusinessScopeGuard)
export class PaymentLinksController {
  constructor(private readonly links: PaymentLinksService) {}

  @ApiOperation({ summary: 'Create (or reuse) a Paymob TEST checkout link for an invoice — amount from the invoice' })
  @Roles('owner', 'admin', 'accountant', 'sales')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('links') create(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: CreatePaymentLinkDto) {
    return this.links.create(u.accessToken, u.id, b, dto);
  }
}
