import { Body, Controller, Delete, HttpCode, Post } from '@nestjs/common';
import { IsString, MinLength } from 'class-validator';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { NotificationsService } from './notifications.service';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';

class SaveTokenDto {
  @IsString() @MinLength(10) fcmToken!: string;
}

/**
 * Device token registration. Called by the Flutter app right after FCM
 * gives it a registration token (typically on every app start).
 */
@ApiTags('notifications')
@ApiBearerAuth('supabase-jwt')
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @ApiOperation({ summary: 'Register or refresh the FCM device token for push notifications' })
  @ApiOkResponse({ description: 'Token saved — { saved: true }' })
  @ApiBadRequestResponse({ description: 'Missing or too-short FCM token' })
  @Post('token')
  @HttpCode(200)
  saveToken(@CurrentUser() user: AuthUser, @Body() dto: SaveTokenDto) {
    return this.notifications.saveToken(user.id, dto.fcmToken);
  }

  @ApiOperation({ summary: 'Remove the FCM device token (on logout or app uninstall)' })
  @ApiOkResponse({ description: 'Token removed — { cleared: true }' })
  @Delete('token')
  @HttpCode(200)
  clearToken(@CurrentUser() user: AuthUser) {
    return this.notifications.clearToken(user.id);
  }
}
