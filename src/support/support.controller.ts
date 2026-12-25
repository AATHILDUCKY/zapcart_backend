import {
  Body,
  Controller,
  Get,
  MessageEvent,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  Sse,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import { Request } from 'express';
import { Observable } from 'rxjs';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { AuthUser } from '../common/interfaces/auth-user.interface';
import {
  AddSupportNoteDto,
  CreateSupportTicketDto,
  SendSupportMessageDto,
  UpdateSupportTicketDto,
} from './dto/support.dto';
import { SupportService } from './support.service';

/**
 * Customer-facing control: forward a delivered order item to the support
 * portal. This is the "Ask for refund" action after delivery is confirmed.
 */
@Controller('support')
export class SupportController {
  constructor(private readonly supportService: SupportService) {}

  /** Ask for a refund on a delivered item — forwards product + every detail to support. */
  @Post('refund-request')
  createRefundRequest(
    @Body() dto: CreateSupportTicketDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.supportService.createRefundRequest(dto, user, req);
  }

  /** The signed-in customer's forwarded support requests. */
  @Get('tickets')
  listMine(@Query() query: Record<string, string | undefined>, @CurrentUser() user: AuthUser) {
    return this.supportService.listMyTickets(query, user);
  }

  @Get('tickets/:id')
  getOne(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser() user: AuthUser,
  ) {
    return this.supportService.getTicket(id, user);
  }

  /** Send a chat message on the customer's own support ticket. */
  @Post('tickets/:id/messages')
  sendMessage(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: SendSupportMessageDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.supportService.sendMessage(id, dto, user, req);
  }

  /** Assigned support agent + support team contact details (call sheet). */
  @Get('contacts')
  contacts(
    @Query('ticketId') ticketId: string | undefined,
    @CurrentUser() user: AuthUser,
  ) {
    return this.supportService.supportContacts(user, ticketId);
  }

  /** Real-time ticket-change feed for the signed-in customer (SSE). */
  @Sse('stream')
  stream(@CurrentUser('id') userId: string): Observable<MessageEvent> {
    return this.supportService.streamForCustomer(userId) as Observable<MessageEvent>;
  }
}

/** Support portal workspace for ADMIN / STAFF / CUSTOMER_SUPPORT. */
@Controller('admin/support')
@Roles(Role.ADMIN, Role.STAFF, Role.CUSTOMER_SUPPORT)
export class AdminSupportController {
  constructor(private readonly supportService: SupportService) {}

  @Get('tickets')
  list(@Query() query: Record<string, string | undefined>) {
    return this.supportService.adminList(query);
  }

  @Get('tickets/:id')
  get(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.supportService.adminGet(id);
  }

  /** Reply in the customer chat thread from the support portal. */
  @Post('tickets/:id/messages')
  sendMessage(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: SendSupportMessageDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.supportService.adminSendMessage(id, dto, user, req);
  }

  /** Real-time ticket-change feed for the support portal (SSE). */
  @Sse('stream')
  stream(): Observable<MessageEvent> {
    return this.supportService.streamForStaff() as Observable<MessageEvent>;
  }

  @Post('tickets/:id/notes')
  addNote(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: AddSupportNoteDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.supportService.adminAddNote(id, dto.note, user, req);
  }

  @Patch('tickets/:id')
  update(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateSupportTicketDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.supportService.adminUpdate(id, dto, user, req);
  }
}
