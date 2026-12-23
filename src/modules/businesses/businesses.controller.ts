import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, UseGuards } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { BusinessesService } from './businesses.service';
import { CreateBusinessDto, LogoCompleteDto, LogoUploadUrlDto, UpdateBusinessDto } from './businesses.dto';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { Roles } from '../../common/decorators/roles.decorator';

@ApiTags('businesses')
@ApiBearerAuth('supabase-jwt')
@Controller('businesses')
export class BusinessesController {
  constructor(private readonly businesses: BusinessesService) {}

  @ApiOperation({ summary: 'List all businesses the authenticated user belongs to' })
  @ApiOkResponse({ description: 'Array of business records the caller is a member of' })
  @Get()
  listMine(@CurrentUser() user: AuthUser) { return this.businesses.listMine(user.accessToken, user.id); }

  @ApiOperation({ summary: 'Create a new business and make the caller its owner' })
  @ApiCreatedResponse({ description: 'Newly created business record' })
  @ApiBadRequestResponse({ description: 'Validation error or tax number already in use' })
  @Post()
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateBusinessDto) {
    return this.businesses.create(user.accessToken, user.id, dto);
  }

  @ApiOperation({ summary: 'Get a business by ID (caller must be a member)' })
  @ApiOkResponse({ description: 'Business record' })
  @ApiNotFoundResponse({ description: 'Business not found or caller is not a member' })
  @Get(':id')
  findOne(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.businesses.findOne(user.accessToken, user.id, id);
  }

  @ApiOperation({ summary: 'Update business details — including sensitive bank fields (owner or admin only)' })
  @ApiOkResponse({ description: 'Updated business record' })
  @ApiNotFoundResponse({ description: 'Business not found' })
  @ApiBadRequestResponse({ description: 'Validation error' })
  @ApiForbiddenResponse({ description: 'Caller is not an owner or admin of the business' })
  @UseGuards(BusinessScopeGuard)
  @Roles('owner', 'admin')
  @Patch(':businessId')
  update(@CurrentUser() user: AuthUser, @Param('businessId', ParseUUIDPipe) id: string, @Body() dto: UpdateBusinessDto) {
    return this.businesses.update(user.accessToken, user.id, id, dto);
  }

  @ApiOperation({ summary: 'List all members of a business (caller must be a member)' })
  @ApiOkResponse({ description: 'Array of business_members rows with role information' })
  @Get(':id/members')
  members(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.businesses.members(user.accessToken, id);
  }

  // ── Logo (owner/admin only) ─────────────────────────────────────────────────

  @ApiOperation({ summary: 'Get a short-lived signed URL to upload a business logo (owner/admin only)' })
  @ApiOkResponse({ description: '{ signedUrl, storagePath } — PUT the file to signedUrl, then call /logo/complete' })
  @ApiBadRequestResponse({ description: 'Wrong file type or size over 5 MB' })
  @ApiForbiddenResponse({ description: 'Caller is not an owner or admin of the business' })
  @UseGuards(BusinessScopeGuard)
  @Roles('owner', 'admin')
  @Post(':businessId/logo/upload-url')
  logoUploadUrl(
    @CurrentUser() user: AuthUser,
    @Param('businessId', ParseUUIDPipe) id: string,
    @Body() dto: LogoUploadUrlDto,
  ) {
    return this.businesses.logoUploadUrl(user.accessToken, user.id, id, dto);
  }

  @ApiOperation({ summary: 'Finalise a logo upload — persists logo_url on the business (owner/admin only)' })
  @ApiOkResponse({ description: '{ logoUrl }' })
  @ApiForbiddenResponse({ description: 'Caller is not an owner or admin of the business' })
  @UseGuards(BusinessScopeGuard)
  @Roles('owner', 'admin')
  @Post(':businessId/logo/complete')
  logoComplete(
    @CurrentUser() user: AuthUser,
    @Param('businessId', ParseUUIDPipe) id: string,
    @Body() dto: LogoCompleteDto,
  ) {
    return this.businesses.logoComplete(user.accessToken, user.id, id, dto);
  }

  @ApiOperation({ summary: 'Remove the business logo (owner/admin only)' })
  @ApiOkResponse({ description: '{ ok: true }' })
  @ApiForbiddenResponse({ description: 'Caller is not an owner or admin of the business' })
  @UseGuards(BusinessScopeGuard)
  @Roles('owner', 'admin')
  @Delete(':businessId/logo')
  deleteLogo(@CurrentUser() user: AuthUser, @Param('businessId', ParseUUIDPipe) id: string) {
    return this.businesses.deleteLogo(user.accessToken, user.id, id);
  }
}
