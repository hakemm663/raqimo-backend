import { Module } from '@nestjs/common';
import { InvoicesController } from './invoices.controller';
import { InvoicesService } from './invoices.service';
import { InvoicePdfService } from './invoice-pdf.service';
import { NotificationsModule } from '../notifications/notifications.module';
import { RecurringInvoicesController } from './recurring-invoices.controller';
import { RecurringInvoicesService } from './recurring-invoices.service';

@Module({
  imports: [NotificationsModule],
  controllers: [InvoicesController, RecurringInvoicesController],
  providers: [InvoicesService, InvoicePdfService, RecurringInvoicesService],
  exports: [InvoicesService, InvoicePdfService, RecurringInvoicesService],
})
export class InvoicesModule {}
