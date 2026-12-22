import { NotificationsModule } from '../notifications/notifications.module';
import { Module } from '@nestjs/common';
import { SupabaseModule } from '../../supabase/supabase.module';
import { WorkController } from './work.controller';
import { WorkService } from './work.service';
import { TaskTemplatesService } from './task-templates.service';
import { SmartAssignService } from './smart-assign.service';

@Module({ imports: [SupabaseModule, NotificationsModule], controllers: [WorkController], providers: [WorkService, TaskTemplatesService, SmartAssignService], exports: [WorkService, TaskTemplatesService, SmartAssignService] })
export class WorkModule {}
