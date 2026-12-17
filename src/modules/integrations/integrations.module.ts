import { Module } from '@nestjs/common';
import { SupabaseModule } from '../../supabase/supabase.module';
import { IntegrationsController } from './integrations.controller';

@Module({ imports: [SupabaseModule], controllers: [IntegrationsController] })
export class IntegrationsModule {}
