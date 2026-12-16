import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { SupabaseModule } from '../../supabase/supabase.module';
import { TeamModule } from '../team/team.module';
import { HrController } from './hr.controller';
import { HrService } from './hr.service';
import { HrPeopleController } from './hr-people.controller';
import { HrPeopleService } from './hr-people.service';

@Module({
  imports: [SupabaseModule, NotificationsModule, TeamModule],
  controllers: [HrPeopleController, HrController],
  providers: [HrService, HrPeopleService],
  exports: [HrService],
})
export class HrModule {}
