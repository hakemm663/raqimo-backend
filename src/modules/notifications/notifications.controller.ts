import { Body, Controller, Delete, HttpCode, Post } from '@nestjs/common';
import { IsString, MinLength } from 'class-validator';
import { NotificationsService } from './notifications.service';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';

class SaveTokenDto {
  @IsString() @MinLength(10) fcmToken!: string;
}

/**
 * Device token registration. Called by the Flutter app right after FCM
 * gives it a registration token (typically on every app start).
 */
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @Post('token')
  @HttpCode(200)
  saveToken(@CurrentUser() user: AuthUser, @Body() dto: SaveTokenDto) {
    return this.notifications.saveToken(user.id, dto.fcmToken);
  }

  @Delete('token')
  @HttpCode(200)
  clearToken(@CurrentUser() user: AuthUser) {
    return this.notifications.clearToken(user.id);
  }
}
