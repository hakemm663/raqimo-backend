import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { IsArray, IsBoolean, IsEnum, IsIn, IsOptional, IsString, MinLength, Matches, ValidateIf, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { NOTIFICATION_GROUPS } from './notification-preferences';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { NotificationsService } from './notifications.service';
import { AttentionService } from './attention.service';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';

const PLATFORMS = ['android', 'ios', 'web'] as const;

class SaveTokenDto {
  @IsString() @MinLength(10) fcmToken!: string;
  @IsOptional() @IsEnum(PLATFORMS) platform?: (typeof PLATFORMS)[number];
}
class ClearTokenDto {
  @IsOptional() @IsString() fcmToken?: string;
  /** Sign out of push on every device. Must be asked for explicitly. */
  @IsOptional() @IsBoolean() allDevices?: boolean;
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
class QuietHoursDto {
  @Matches(HHMM) from!: string;
  @Matches(HHMM) to!: string;
}
class PreferencesDto {
  /** Topics that must not push. Replaces the list. */
  @IsOptional() @IsArray() @IsIn(NOTIFICATION_GROUPS, { each: true }) muted?: string[];
  /** Cairo hours without pushes; null turns them off. */
  @ValidateIf((o: PreferencesDto) => o.quiet !== undefined && o.quiet !== null) @ValidateNested() @Type(() => QuietHoursDto) quiet?: QuietHoursDto | null;
}

/**
 * Device token registration + the in-app notification feed. Tokens are
 * registered by both the Flutter app and the web app (platform='web') after
 * FCM issues a registration token.
 */
@ApiTags('notifications')
@ApiBearerAuth('supabase-jwt')
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService, private readonly attention: AttentionService) {}

  @ApiOperation({ summary: 'Register or refresh a device token (android | ios | web) for push notifications' })
  @ApiOkResponse({ description: 'Token saved — { saved: true }' })
  @ApiBadRequestResponse({ description: 'Missing or too-short FCM token' })
  @Post('token')
  @HttpCode(200)
  saveToken(@CurrentUser() user: AuthUser, @Body() dto: SaveTokenDto) {
    return this.notifications.saveToken(user.id, dto.fcmToken, dto.platform ?? 'android');
  }

  @ApiOperation({ summary: 'Remove this device token on logout; every device only with allDevices: true' })
  @ApiOkResponse({ description: 'Token removed — { cleared: true }' })
  @Delete('token')
  @HttpCode(200)
  clearToken(@CurrentUser() user: AuthUser, @Body() dto: ClearTokenDto) {
    return this.notifications.clearToken(user.id, dto.fcmToken, dto.allDevices === true);
  }

  @ApiOperation({ summary: 'What this person wants pushed: topics with their names, and quiet hours. The inbox always keeps everything' })
  @Get('preferences')
  preferences(@CurrentUser() user: AuthUser) {
    return this.notifications.preferences(user.accessToken, user.id);
  }

  @ApiOperation({ summary: 'Save muted topics and/or quiet hours (applies on every device, also while the app is closed)' })
  @Patch('preferences')
  savePreferences(@CurrentUser() user: AuthUser, @Body() dto: PreferencesDto) {
    return this.notifications.savePreferences(user.accessToken, user.id, dto);
  }

  @ApiOperation({ summary: 'In-app notification feed (newest first) with unread count' })
  @ApiOkResponse({ description: '{ data: [...], unread: number }' })
  @Get()
  feed(@CurrentUser() user: AuthUser, @Query('unreadOnly') unreadOnly?: string) {
    return this.notifications.feed(user.accessToken, user.id, unreadOnly === 'true');
  }

  @ApiOperation({ summary: 'Needs attention (managers): overdue / blocked / unassigned tasks, overdue invoices, deals to bill, stale deals, overdue follow-ups, leave to decide, onboarding gaps, orders to prepare, low stock' })
  @ApiHeader({ name: 'X-Business-Id', description: 'Target business (UUID).', required: true })
  @ApiOkResponse({ description: '[{ id, kind, severity, count, title, titleAr, body, bodyAr, amount?, currency?, route, params?, createdAt }] (urgent first)' })
  @UseGuards(BusinessScopeGuard)
  @Roles('viewer')
  @Get('attention')
  needsAttention(@CurrentUser() user: AuthUser, @BusinessId() businessId: string) {
    return this.attention.list(user.accessToken, businessId);
  }

  @ApiOperation({ summary: 'Mark one notification as read' })
  @ApiOkResponse({ description: '{ id, read: true }' })
  @Patch(':id/read')
  markRead(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.notifications.markRead(user.accessToken, user.id, id);
  }

  @ApiOperation({ summary: 'Mark all notifications as read' })
  @ApiOkResponse({ description: '{ ok: true }' })
  @Patch('read-all')
  markAllRead(@CurrentUser() user: AuthUser) {
    return this.notifications.markAllRead(user.accessToken, user.id);
  }

  @ApiOperation({ summary: 'Account health: onboarding completeness % and the specific steps still missing' })
  @ApiHeader({ name: 'X-Business-Id', description: 'Target business (UUID).', required: true })
  @ApiOkResponse({ description: '{ percent, completed, total, missing: [{ key, labelEn, labelAr }] }' })
  @UseGuards(BusinessScopeGuard)
  @Get('account-health')
  accountHealth(@CurrentUser() user: AuthUser, @BusinessId() businessId: string) {
    return this.notifications.accountHealth(user.accessToken, businessId);
  }
}
