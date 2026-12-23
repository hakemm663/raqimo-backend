import { Module } from '@nestjs/common';
import { AiController } from './ai.controller';
import { AiService } from './ai.service';
import { AlertsService } from './audit/alerts.service';
import { BusinessAuditService } from './audit/business-audit.service';
import { ConversationStore } from './conversation.store';
import { InvoiceParser } from './invoice-parser.service';
import { ProposalExecutor } from './proposals/proposal-executor.service';
import { ReminderTextService } from './proposals/reminder-text.service';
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
  providers: [
    AiService, InsightsService, AgentActionsService,
    ConversationStore, BusinessAuditService, AlertsService, InvoiceParser, ProposalExecutor, ReminderTextService,
  ],
  exports: [InsightsService],
})
export class AiModule {}
