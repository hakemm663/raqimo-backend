import { Module } from '@nestjs/common';
import { BusinessesController } from './businesses.controller';
import { BusinessesService } from './businesses.service';
import { NotificationsModule } from '../notifications/notifications.module';
import { LifecycleModule } from '../lifecycle/lifecycle.module';
import { BusinessProfileController, KnowledgeSearchController } from './business-profile.controller';
import { BusinessProfileService } from './business-profile.service';
@Module({
  imports: [NotificationsModule, LifecycleModule],
  // Order matters: BusinessProfileController's static /businesses/profile|knowledge routes
  // must be registered before BusinessesController's GET /businesses/:id.
  controllers: [BusinessProfileController, KnowledgeSearchController, BusinessesController],
  providers: [BusinessesService, BusinessProfileService],
  exports: [BusinessProfileService],
})
export class BusinessesModule {}
