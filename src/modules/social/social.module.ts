import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { SocialController } from './social.controller';
import { MetaWebhookController } from './meta-webhook.controller';
import { SocialService } from './social.service';
import { MetaConnectService } from './meta-connect.service';

@Module({
  imports: [NotificationsModule],
  controllers: [SocialController, MetaWebhookController],
  providers: [SocialService, MetaConnectService],
  exports: [MetaConnectService, SocialService],
})
export class SocialModule {}
