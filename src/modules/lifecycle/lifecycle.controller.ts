import { Controller, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsInt, IsOptional, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';
import { HistoryService } from './history.service';
import { AutomationService } from './automation.service';
import { SupabaseService } from '../../supabase/supabase.service';

class HistoryQueryDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
}

/** Owner-facing lifecycle: the history of what happened (people and Raqimo's automation). */
@ApiTags('lifecycle')
@ApiBearerAuth('supabase-jwt')
@ApiHeader({ name: 'X-Business-Id', required: true })
@Controller('lifecycle')
@UseGuards(BusinessScopeGuard)
@Roles('viewer')
export class LifecycleController {
  constructor(
    private readonly history: HistoryService,
    private readonly automation: AutomationService,
    private readonly supabase: SupabaseService,
  ) {}

  @ApiOperation({ summary: 'Business history, newest first: deal/task/order changes and automation runs (limit ≤ 100, default 30)' })
  @Get('history') list(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() q: HistoryQueryDto) {
    return this.history.list(u.accessToken, b, q.limit ?? 30);
  }

  @ApiOperation({ summary: 'Owner/admin: start onboarding for a won deal now (project + checklist tasks). Idempotent; answers the "start onboarding?" notice.' })
  @Roles('admin')
  @HttpCode(200)
  @Post('deals/:id/onboard') async onboard(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', new ParseUUIDPipe()) id: string) {
    // Visible to the caller under RLS first; the chain then re-checks the actor is owner/admin.
    const { data, error } = await this.supabase.forUser(u.accessToken).from('deals').select('id').eq('business_id', b).eq('id', id).maybeSingle();
    if (error || !data) throw new NotFoundException('Deal not found.');
    return this.automation.onDealWon(b, id, { source: 'manual', actorUserId: u.id });
  }
}
