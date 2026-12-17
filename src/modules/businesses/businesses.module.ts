import { Module } from '@nestjs/common';
import { BusinessesController } from './businesses.controller';
import { BusinessesService } from './businesses.service';
import { NotificationsModule } from '../notifications/notifications.module';
import { LifecycleModule } from '../lifecycle/lifecycle.module';
@Module({
  imports: [NotificationsModule, LifecycleModule],
  controllers: [BusinessesController],
  providers: [BusinessesService],
})
export class BusinessesModule {}
