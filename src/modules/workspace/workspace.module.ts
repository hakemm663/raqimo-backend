import { Module } from '@nestjs/common';
import { SupabaseModule } from '../../supabase/supabase.module';
import { WorkspaceController, WorkspacePresetsController } from './workspace.controller';
import { WorkspaceService } from './workspace.service';

@Module({ imports: [SupabaseModule], controllers: [WorkspacePresetsController, WorkspaceController], providers: [WorkspaceService] })
export class WorkspaceModule {}
