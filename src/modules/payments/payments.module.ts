import { AgentModule } from '../ai/agent.module';
import { Module } from '@nestjs/common';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { ReceiptsService } from './receipts.service';
import { NotificationsModule } from '../notifications/notifications.module';
import { ExpenseBudgetsController } from './expense-budgets.controller';
import { RecurringExpensesController } from './recurring-expenses.controller';
import { RecurringExpensesService } from './recurring-expenses.service';
import { ExpenseBudgetsService } from './expense-budgets.service';

@Module({
  imports: [NotificationsModule, AgentModule],
  controllers: [PaymentsController, ExpenseBudgetsController, RecurringExpensesController],
  providers: [PaymentsService, ReceiptsService, ExpenseBudgetsService, RecurringExpensesService],
  exports: [PaymentsService, ExpenseBudgetsService],
})
export class PaymentsModule {}
