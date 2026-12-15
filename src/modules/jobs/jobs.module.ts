import { InvoicesModule } from '../invoices/invoices.module';
import { Module } from '@nestjs/common';
import { JobsController } from './jobs.controller';
import { JobsService } from './jobs.service';
import { NotificationsModule } from '../notifications/notifications.module';
import { SocialModule } from '../social/social.module';
import { EmailModule } from '../../email/email.module';

@Module({
  imports: [NotificationsModule, SocialModule, InvoicesModule, EmailModule],
  controllers: [JobsController],
  providers: [JobsService],
})
export class JobsModule {}
