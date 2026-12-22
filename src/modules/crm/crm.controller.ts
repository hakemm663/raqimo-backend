import { UseInterceptors } from '@nestjs/common';
import { PushFlushInterceptor } from '../notifications/push-flush.interceptor';
import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';
import { CrmService } from './crm.service';
import {
  CompanyDto, ConvertLeadDto, ListCompaniesDto, UpdateCompanyDto,
  CreateActivityDto, CreateDealDto, DealInvoiceDto, DealProjectDto, ListActivitiesDto, ListDealsDto, MoveDealDto, UpdateActivityDto,
  UpdateDealDto,
} from './crm.dto';

const ID = new ParseUUIDPipe();

/** Sales pipeline. Read: managers, accountants, viewers, sales. Write: owner, admin, sales (RLS mirrors this). */
@ApiTags('crm')
@ApiBearerAuth('supabase-jwt')
@ApiHeader({ name: 'X-Business-Id', required: true })
@Controller('crm')
@UseGuards(BusinessScopeGuard)
@UseInterceptors(PushFlushInterceptor)
@Roles('viewer', 'sales')
export class CrmController {
  constructor(private readonly crm: CrmService) {}

  @ApiOperation({ summary: 'Sales overview: leads funnel, sources, pipeline, follow-ups due, top deals' })
  @Get('overview') overview(@CurrentUser() u: AuthUser, @BusinessId() b: string) {
    return this.crm.overview(u.accessToken, b);
  }

  @ApiOperation({ summary: 'Convert a lead: qualify it, link or create its company, optionally open a deal' })
  @Roles('admin', 'sales')
  @Post('leads/:id/convert') convertLead(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: ConvertLeadDto) {
    return this.crm.convertLead(u.accessToken, b, id, dto);
  }

  @Get('companies') listCompanies(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() q: ListCompaniesDto) {
    return this.crm.listCompanies(u.accessToken, b, q);
  }
  @Get('companies/:id') getCompany(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) {
    return this.crm.getCompany(u.accessToken, b, id);
  }
  @Roles('admin', 'sales')
  @Post('companies') createCompany(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: CompanyDto) {
    return this.crm.createCompany(u.accessToken, u.id, b, dto);
  }
  @Roles('admin', 'sales')
  @Patch('companies/:id') updateCompany(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: UpdateCompanyDto) {
    return this.crm.updateCompany(u.accessToken, b, id, dto);
  }
  @Roles('admin', 'sales')
  @Delete('companies/:id') removeCompany(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) {
    return this.crm.removeCompany(u.accessToken, b, id);
  }

  @ApiOperation({ summary: "A lead's AI qualification (answers, fit, stage, next action) — null when none yet" })
  @Roles('viewer', 'sales') @Get('leads/:id/qualification') leadQualification(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) {
    return this.crm.leadQualification(u.accessToken, b, id);
  }

  @ApiOperation({ summary: 'Pipeline summary: count and value per stage, weighted forecast, win rate' })
  @Get('pipeline') pipeline(@CurrentUser() u: AuthUser, @BusinessId() b: string) {
    return this.crm.pipeline(u.accessToken, b);
  }

  @ApiOperation({ summary: 'List deals (filter by stage, customer, owner; search title/source)' })
  @Get('deals') listDeals(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() q: ListDealsDto) {
    return this.crm.listDeals(u.accessToken, b, q);
  }

  @Get('deals/:id') getDeal(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) {
    return this.crm.getDeal(u.accessToken, b, id);
  }

  @ApiOperation({ summary: 'Create a deal. Defaults: stage new, owner = caller.' })
  @Roles('admin', 'sales')
  @Post('deals') createDeal(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: CreateDealDto) {
    return this.crm.createDeal(u.accessToken, u.id, b, dto);
  }

  @Roles('admin', 'sales')
  @Patch('deals/:id') updateDeal(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: UpdateDealDto) {
    return this.crm.updateDeal(u.accessToken, b, id, dto, u.id);
  }

  @ApiOperation({ summary: 'Move a deal to a stage. Won → lead becomes customer; lost needs a reason.' })
  @Roles('admin', 'sales')
  @Post('deals/:id/stage') moveDeal(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: MoveDealDto) {
    return this.crm.moveDeal(u.accessToken, b, id, dto, u.id);
  }

  @ApiOperation({ summary: 'Create the invoice for a won deal (accounting roles)' })
  @Roles('owner', 'admin', 'accountant')
  @Post('deals/:id/invoice') invoiceDeal(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: DealInvoiceDto) {
    return this.crm.invoiceDeal(u.accessToken, u.id, b, id, dto);
  }

  @ApiOperation({ summary: 'Start a project from a deal (customer, company, owner, budget carried over). Idempotent: returns the existing project.' })
  @Roles('admin')
  @Post('deals/:id/project') dealProject(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: DealProjectDto) {
    return this.crm.dealToProject(u.accessToken, b, id, dto);
  }

  @Roles('admin', 'sales')
  @Delete('deals/:id') removeDeal(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) {
    return this.crm.removeDeal(u.accessToken, b, id);
  }

  @ApiOperation({ summary: 'Follow-ups: calls, meetings, notes. state=open|done|overdue|all, assignee=me' })
  @Get('activities') listActivities(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() q: ListActivitiesDto) {
    return this.crm.listActivities(u.accessToken, u.id, b, q);
  }

  @Roles('admin', 'sales')
  @Post('activities') createActivity(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: CreateActivityDto) {
    return this.crm.createActivity(u.accessToken, u.id, b, dto);
  }

  @Roles('admin', 'sales')
  @Patch('activities/:id') updateActivity(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: UpdateActivityDto) {
    return this.crm.updateActivity(u.accessToken, b, id, dto);
  }

  @Roles('admin', 'sales')
  @Delete('activities/:id') removeActivity(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) {
    return this.crm.removeActivity(u.accessToken, b, id);
  }
}
