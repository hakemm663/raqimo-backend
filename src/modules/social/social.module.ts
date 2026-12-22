import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { SocialController } from './social.controller';
import { MetaWebhookController } from './meta-webhook.controller';
import { SocialService } from './social.service';
import { MetaConnectService } from './meta-connect.service';
import { QuickRepliesService } from './quick-replies.service';
import { InboxRulesService } from './inbox-rules.service';
import { SalesSimulatorController, SalesSimulatorService } from './sales-simulator';

@Module({
  imports: [NotificationsModule],
  controllers: [SocialController, MetaWebhookController, SalesSimulatorController],
  providers: [SocialService, MetaConnectService, QuickRepliesService, InboxRulesService, SalesSimulatorService],
  exports: [MetaConnectService, SocialService],
})
export class SocialModule {}
