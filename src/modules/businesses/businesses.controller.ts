import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { BusinessesService } from './businesses.service';
import { CreateBusinessDto, UpdateBusinessDto } from './businesses.dto';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';

@ApiTags('businesses')
@ApiBearerAuth('supabase-jwt')
@Controller('businesses')
export class BusinessesController {
  constructor(private readonly businesses: BusinessesService) {}

  @ApiOperation({ summary: 'List all businesses the authenticated user belongs to' })
  @ApiOkResponse({ description: 'Array of business records the caller is a member of' })
  @Get()
  listMine(@CurrentUser() user: AuthUser) { return this.businesses.listMine(user.accessToken); }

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
    return this.businesses.findOne(user.accessToken, id);
  }

  @ApiOperation({ summary: 'Update business details (owner or admin only)' })
  @ApiOkResponse({ description: 'Updated business record' })
  @ApiNotFoundResponse({ description: 'Business not found' })
  @ApiBadRequestResponse({ description: 'Validation error' })
  @Patch(':id')
  update(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateBusinessDto) {
    return this.businesses.update(user.accessToken, id, dto);
  }

  @ApiOperation({ summary: 'List all members of a business (caller must be a member)' })
  @ApiOkResponse({ description: 'Array of business_members rows with role information' })
  @Get(':id/members')
  members(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.businesses.members(user.accessToken, id);
  }
}
