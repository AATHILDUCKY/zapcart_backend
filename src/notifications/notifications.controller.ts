import {
  Controller,
  Delete,
  Get,
  HttpCode,
  MessageEvent,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Sse,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Observable } from 'rxjs';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { NotificationsService } from './notifications.service';

@Controller('notifications')
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @Get()
  list(
    @CurrentUser('id') userId: string,
    @Query() query: { page?: string; limit?: string; unread?: string; type?: string },
  ) {
    return this.notifications.list(userId, query);
  }

  @Get('unread-count')
  async unreadCount(@CurrentUser('id') userId: string) {
    return { unreadCount: await this.notifications.unreadCount(userId) };
  }

  /** Real-time feed (Server-Sent Events). Auth via Bearer header or access_token cookie. */
  @Sse('stream')
  stream(@CurrentUser('id') userId: string): Observable<MessageEvent> {
    return this.notifications.stream(userId) as Observable<MessageEvent>;
  }

  @Patch('read-all')
  markAllRead(@CurrentUser('id') userId: string) {
    return this.notifications.markAllRead(userId);
  }

  @Patch(':id/read')
  markRead(
    @CurrentUser('id') userId: string,
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.notifications.markRead(userId, id);
  }

  @Delete(':id')
  remove(
    @CurrentUser('id') userId: string,
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.notifications.remove(userId, id);
  }

  @Delete()
  @HttpCode(200)
  clearAll(@CurrentUser('id') userId: string) {
    return this.notifications.clearAll(userId);
  }

  /** Admin utility: send a test notification to the signed-in account. */
  @Post('test')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async sendTest(@CurrentUser('id') userId: string) {
    await this.notifications.push({
      userIds: userId,
      type: 'SYSTEM',
      title: 'Test notification',
      body: 'Notifications are working. You will see order, delivery and account updates here.',
      link: '/account',
    });
    return { sent: true };
  }
}
