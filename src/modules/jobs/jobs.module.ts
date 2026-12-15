import { InvoicesModule } from '../invoices/invoices.module';
import { Module } from '@nestjs/common';
import { JobsController } from './jobs.controller';
import { JobsService } from './jobs.service';
import { NotificationsModule } from '../notifications/notifications.module';
import { SocialModule } from '../social/social.module';

@Module({
  imports: [NotificationsModule, SocialModule, InvoicesModule],
  controllers: [JobsController],
  providers: [JobsService],
})
export class JobsModule {}
