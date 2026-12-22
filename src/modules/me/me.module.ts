import { Module } from '@nestjs/common';
import { LifecycleModule } from '../lifecycle/lifecycle.module';
import { MeController } from './me.controller';
import { MeService } from './me.service';

@Module({ imports: [LifecycleModule], controllers: [MeController], providers: [MeService] })
export class MeModule {}
