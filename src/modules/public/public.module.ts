import { Module } from '@nestjs/common';
import { PublicController } from './public.controller';
import { InvoicePdfService } from '../invoices/invoice-pdf.service';

@Module({ controllers: [PublicController], providers: [InvoicePdfService] })
export class PublicModule {}
