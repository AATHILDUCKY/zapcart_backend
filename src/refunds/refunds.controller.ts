import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, Req } from '@nestjs/common';
import { Role } from '@prisma/client';
import { Request } from 'express';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { AuthUser } from '../common/interfaces/auth-user.interface';
import { CreateRefundDto } from './dto/refund.dto';
import { RefundsService } from './refunds.service';

@Controller('refunds')
@Roles(Role.ADMIN, Role.STAFF, Role.FINANCE)
export class RefundsController {
  constructor(private readonly refundsService: RefundsService) {}

  @Get()
  list(@Query() query: Record<string, string | undefined>) {
    return this.refundsService.list(query);
  }

  @Get(':id')
  get(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.refundsService.get(id);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @Post()
  create(@Body() dto: CreateRefundDto, @CurrentUser() user: AuthUser, @Req() req: Request) {
    return this.refundsService.create(dto, user, req);
  }
}
