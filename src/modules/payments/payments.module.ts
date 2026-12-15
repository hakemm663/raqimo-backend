import { AgentModule } from '../ai/agent.module';
import { Module } from '@nestjs/common';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { ReceiptsService } from './receipts.service';
import { NotificationsModule } from '../notifications/notifications.module';
import { ExpenseBudgetsController } from './expense-budgets.controller';
import { ExpenseBudgetsService } from './expense-budgets.service';

@Module({
  imports: [NotificationsModule, AgentModule],
  controllers: [PaymentsController, ExpenseBudgetsController],
  providers: [PaymentsService, ReceiptsService, ExpenseBudgetsService],
  exports: [PaymentsService, ExpenseBudgetsService],
})
export class PaymentsModule {}
