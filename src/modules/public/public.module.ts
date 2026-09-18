import { Module } from '@nestjs/common';
import { PublicController } from './public.controller';
import { InvoicePdfService } from '../invoices/invoice-pdf.service';
import { NotificationsModule } from '../notifications/notifications.module';

@Module({
  imports: [NotificationsModule],
  controllers: [PublicController],
  providers: [InvoicePdfService],
})
export class PublicModule {}
