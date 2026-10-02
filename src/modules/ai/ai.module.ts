import { Module } from '@nestjs/common';
import { AiController } from './ai.controller';
import { AiService } from './ai.service';
import { InsightsService } from './insights/insights.service';
import { ReportsModule } from '../reports/reports.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { InvoicesModule } from '../invoices/invoices.module';
import { PaymentsModule } from '../payments/payments.module';
import { CustomersModule } from '../customers/customers.module';

@Module({
  imports: [ReportsModule, NotificationsModule, InvoicesModule, PaymentsModule, CustomersModule],
  controllers: [AiController],
  providers: [AiService, InsightsService],
  exports: [InsightsService],
})
export class AiModule {}
