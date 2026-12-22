import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { BusinessRole, Roles } from '../../common/decorators/roles.decorator';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';
import { BusinessProfileService } from './business-profile.service';
import { KnowledgeSearchDto, LearnWebsiteDto, ListKnowledgeDto, ManualKnowledgeDto, UpdateBusinessProfileDto } from './profile.dto';

/**
 * Settings → Business & AI knowledge. Registered BEFORE BusinessesController so the static
 * /businesses/profile and /businesses/knowledge paths win over GET /businesses/:id.
 * Read: any member (knowledge: not courier/cashier); write: owner/admin; autonomy: owner only.
 */
@ApiTags('businesses')
@ApiBearerAuth('supabase-jwt')
@ApiHeader({ name: 'X-Business-Id', required: true })
@Controller('businesses')
@UseGuards(BusinessScopeGuard)
export class BusinessProfileController {
  constructor(private readonly profiles: BusinessProfileService) {}

  @ApiOperation({ summary: 'The business AI brief: website, about, ideal customer, qualifying questions, playbook, autonomy, learning status' })
  @Get('profile') get(@CurrentUser() u: AuthUser, @BusinessId() b: string) { return this.profiles.get(u.accessToken, b); }

  @ApiOperation({ summary: 'Update the AI brief (owner/admin; aiAutonomy owner only). Partial.' })
  @Roles('owner', 'admin')
  @Put('profile') update(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Req() req: { businessRole: BusinessRole }, @Body() dto: UpdateBusinessProfileDto) {
    return this.profiles.update(u.accessToken, u.id, b, req.businessRole, dto);
  }

  @ApiOperation({ summary: 'Learn the website (same site, up to 15 pages, robots.txt honoured). Returns at once; poll GET /businesses/profile.' })
  @Roles('owner', 'admin')
  @Throttle({ default: { limit: 5, ttl: 10 * 60_000 } })
  @HttpCode(202)
  @Post('knowledge/learn') learn(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: LearnWebsiteDto) {
    return this.profiles.learn(u.accessToken, u.id, b, dto.url);
  }

  @ApiOperation({ summary: 'What the AI learned (excerpts)' })
  @Roles('viewer', 'sales', 'staff')
  @Get('knowledge') list(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() q: ListKnowledgeDto) {
    return this.profiles.listKnowledge(u.accessToken, b, q);
  }

  @ApiOperation({ summary: 'Add a manual note the AI should know (product detail, FAQ, policy)' })
  @Roles('owner', 'admin')
  @Post('knowledge') add(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: ManualKnowledgeDto) {
    return this.profiles.addManual(u.accessToken, u.id, b, dto);
  }

  @ApiOperation({ summary: 'Forget one knowledge item' })
  @Roles('owner', 'admin')
  @Delete('knowledge/:id') remove(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.profiles.removeKnowledge(u.accessToken, u.id, b, id);
  }
}

/** GET /ai/knowledge/search — lives here (not in ai.controller.ts) to keep module ownership clean; agreed with A3. */
@ApiTags('ai')
@ApiBearerAuth('supabase-jwt')
@ApiHeader({ name: 'X-Business-Id', required: true })
@Controller('ai')
@UseGuards(BusinessScopeGuard)
export class KnowledgeSearchController {
  constructor(private readonly profiles: BusinessProfileService) {}

  @ApiOperation({ summary: 'Full-text search over what the AI learned about this business' })
  @Roles('viewer', 'sales', 'staff')
  @Get('knowledge/search') search(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() q: KnowledgeSearchDto) {
    return this.profiles.search(u.accessToken, b, q.q, q.limit ?? 6);
  }
}
