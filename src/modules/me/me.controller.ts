import { Body, Controller, Delete, Get, HttpCode, Patch } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { MeService } from './me.service';
import { UpdateProfileDto } from './me.dto';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';

@ApiTags('me')
@ApiBearerAuth('supabase-jwt')
@Controller('me')
export class MeController {
  constructor(private readonly me: MeService) {}

  @ApiOperation({ summary: 'Signed-in user profile + businesses they belong to (bootstrap call after login)' })
  @ApiOkResponse({
    description: 'Profile with membership summary',
    schema: {
      example: {
        id: 'uuid', email: 'owner@company.com', full_name: 'Mohamed', phone: null, locale: 'ar',
        businesses: [{ id: 'uuid', name: 'Hakem Tech', name_ar: 'مؤسستي', role: 'owner' }],
      },
    },
  })
  @Get()
  get(@CurrentUser() user: AuthUser) {
    return this.me.get(user);
  }

  @ApiOperation({ summary: 'Update the signed-in user profile (full name, phone, locale)' })
  @ApiOkResponse({ description: 'Updated profile row' })
  @Patch()
  update(@CurrentUser() user: AuthUser, @Body() dto: UpdateProfileDto) {
    return this.me.update(user, dto);
  }

  @ApiOperation({
    summary: 'Permanently delete the signed-in user account and the businesses they own. Irreversible.',
  })
  @ApiOkResponse({ description: '{ deleted: true }' })
  @Delete()
  @HttpCode(200)
  deleteAccount(@CurrentUser() user: AuthUser) {
    return this.me.deleteAccount(user);
  }
}
