import { Module } from '@nestjs/common';
import { EmailModule } from '../../email/email.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { LifecycleService } from './lifecycle.service';

@Module({
  imports: [EmailModule, NotificationsModule],
  providers: [LifecycleService],
  exports: [LifecycleService],
})
export class LifecycleModule {}
