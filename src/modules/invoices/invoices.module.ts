import { Module } from '@nestjs/common';
import { InvoicesController } from './invoices.controller';
import { InvoicesService } from './invoices.service';
import { InvoicePdfService } from './invoice-pdf.service';
import { NotificationsModule } from '../notifications/notifications.module';
import { RecurringInvoicesController } from './recurring-invoices.controller';
import { RecurringInvoicesService } from './recurring-invoices.service';
import { InvoiceRemindersController } from './invoice-reminders.controller';
import { InvoiceRemindersService } from './invoice-reminders.service';
import { SocialModule } from '../social/social.module';
import { InvoiceWhatsAppService } from './invoice-whatsapp.service';

@Module({
  imports: [NotificationsModule, SocialModule],
  controllers: [InvoicesController, RecurringInvoicesController, InvoiceRemindersController],
  providers: [InvoicesService, InvoicePdfService, RecurringInvoicesService, InvoiceRemindersService, InvoiceWhatsAppService],
  exports: [InvoicesService, InvoicePdfService, RecurringInvoicesService, InvoiceRemindersService, InvoiceWhatsAppService],
})
export class InvoicesModule {}
