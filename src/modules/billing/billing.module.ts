import { Module } from '@nestjs/common';
import { BillingController } from './billing.controller';
import { BillingService } from './billing.service';
import { PaymobService } from './paymob.service';
import { NotificationsModule } from '../notifications/notifications.module';
import { EmailModule } from '../../email/email.module';
import { PlanNoticeService } from './plan-notice.service';
import { PaymentLinksController } from './payment-links.controller';
import { PaymentLinksService } from './payment-links.service';

@Module({
  imports: [NotificationsModule, EmailModule],
  controllers: [BillingController, PaymentLinksController],
  providers: [BillingService, PaymobService, PaymentLinksService, PlanNoticeService],
  exports: [PaymentLinksService, PlanNoticeService],
})
export class BillingModule {}
