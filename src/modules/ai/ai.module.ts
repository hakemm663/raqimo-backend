import { Module } from '@nestjs/common';
import { AiController } from './ai.controller';
import { AiService } from './ai.service';
import { InsightsService } from './insights/insights.service';
import { ReportsModule } from '../reports/reports.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { InvoicesModule } from '../invoices/invoices.module';
import { PaymentsModule } from '../payments/payments.module';
import { CustomersModule } from '../customers/customers.module';
import { CrmModule } from '../crm/crm.module';
import { WorkModule } from '../work/work.module';
import { HrModule } from '../hr/hr.module';
import { SocialModule } from '../social/social.module';
import { CommerceModule } from '../commerce/commerce.module';
import { AgentModule } from './agent.module';
import { AgentActionsService } from './agent-actions.service';
import { ProposalsModule } from '../proposals/proposals.module';

@Module({
  imports: [ReportsModule, NotificationsModule, InvoicesModule, PaymentsModule, CustomersModule, CrmModule, WorkModule, HrModule, SocialModule, CommerceModule, ProposalsModule, AgentModule],
  controllers: [AiController],
  providers: [AiService, InsightsService, AgentActionsService],
  exports: [InsightsService],
})
export class AiModule {}
