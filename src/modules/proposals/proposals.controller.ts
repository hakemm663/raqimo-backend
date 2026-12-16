import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { SupabaseAuthGuard } from '../../common/guards/supabase-auth.guard';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser, AuthUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';
import { ProposalsService } from './proposals.service';
import { CreateProposalDto, ListProposalsDto, UpdateProposalDto } from './proposals.dto';

@ApiTags('proposals')
@ApiBearerAuth()
@UseGuards(SupabaseAuthGuard, BusinessScopeGuard)
@Controller('proposals')
export class ProposalsController {
  constructor(private readonly service: ProposalsService) {}

  @ApiOperation({ summary: 'Create a draft proposal.' })
  @Post()
  @Roles('owner', 'admin', 'accountant', 'sales')
  create(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: CreateProposalDto) {
    return this.service.create(u.accessToken, u.id, b, dto);
  }

  @ApiOperation({ summary: 'List proposals with optional status/customer/deal filters.' })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'customerId', required: false })
  @ApiQuery({ name: 'dealId', required: false })
  @ApiQuery({ name: 'q', required: false })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @Get()
  @Roles('owner', 'admin', 'accountant', 'viewer', 'sales')
  list(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() dto: ListProposalsDto) {
    return this.service.list(u.accessToken, b, dto);
  }

  @ApiOperation({ summary: 'Get a single proposal.' })
  @Get(':id')
  @Roles('owner', 'admin', 'accountant', 'viewer', 'sales')
  findOne(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.findOne(u.accessToken, b, id);
  }

  @ApiOperation({ summary: 'Update a draft or sent proposal.' })
  @Patch(':id')
  @Roles('owner', 'admin', 'accountant', 'sales')
  update(
    @CurrentUser() u: AuthUser,
    @BusinessId() b: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateProposalDto,
  ) {
    return this.service.update(u.accessToken, b, id, dto);
  }

  @ApiOperation({ summary: 'Mark proposal as sent (draft → sent).' })
  @Post(':id/send')
  @Roles('owner', 'admin', 'accountant', 'sales')
  send(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.send(u.accessToken, b, id);
  }

  @ApiOperation({ summary: 'Mark proposal as accepted (sent → accepted).' })
  @Post(':id/accept')
  @Roles('owner', 'admin', 'accountant', 'sales')
  accept(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.accept(u.accessToken, b, id);
  }

  @ApiOperation({ summary: 'Mark proposal as rejected (sent → rejected).' })
  @Post(':id/reject')
  @Roles('owner', 'admin', 'accountant', 'sales')
  reject(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.reject(u.accessToken, b, id);
  }

  @ApiOperation({ summary: 'Convert an accepted proposal to an invoice (accepted → converted).' })
  @Post(':id/convert')
  @Roles('owner', 'admin', 'accountant')
  convert(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.convert(u.accessToken, u.id, b, id);
  }

  @ApiOperation({ summary: 'Delete a draft proposal.' })
  @Delete(':id')
  @Roles('owner', 'admin')
  remove(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.remove(u.accessToken, b, id);
  }
}
