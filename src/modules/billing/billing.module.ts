import { Module } from '@nestjs/common';
import { BillingController } from './billing.controller';
import { BillingService } from './billing.service';
import { PaymobService } from './paymob.service';
import { NotificationsModule } from '../notifications/notifications.module';
import { EmailModule } from '../../email/email.module';

@Module({ imports: [NotificationsModule, EmailModule], controllers: [BillingController], providers: [BillingService, PaymobService] })
export class BillingModule {}
