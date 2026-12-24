import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import { Request } from 'express';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { AuthUser } from '../common/interfaces/auth-user.interface';
import {
  CloseReturnDto,
  CreateReturnDto,
  InspectReturnDto,
  ReceiveReturnDto,
  RejectReturnDto,
  ResolveReturnDto,
} from './dto/return.dto';
import { ReturnsReportsService } from './returns.reports';
import { ReturnsService } from './returns.service';

@Controller('returns')
export class ReturnsController {
  constructor(private readonly returnsService: ReturnsService) {}

  @Post()
  create(@Body() dto: CreateReturnDto, @CurrentUser() user: AuthUser, @Req() req: Request) {
    return this.returnsService.create(dto, user, req);
  }

  @Get()
  list(@Query() query: Record<string, string | undefined>, @CurrentUser() user: AuthUser) {
    return this.returnsService.list(query, user);
  }

  @Get('eligible-items')
  eligibleItems(@Query() query: Record<string, string | undefined>, @CurrentUser() user: AuthUser) {
    return this.returnsService.eligibleItems(query, user);
  }

  @Get(':id')
  get(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser() user: AuthUser,
  ) {
    return this.returnsService.get(id, user);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @Patch(':id/approve')
  approve(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: RejectReturnDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.returnsService.approve(id, user, dto, req);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @Patch(':id/reject')
  reject(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: RejectReturnDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.returnsService.reject(id, user, dto, req);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @Patch(':id/receive')
  receive(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: ReceiveReturnDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.returnsService.receive(id, user, dto, req);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @Patch(':id/inspect')
  inspect(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: InspectReturnDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.returnsService.inspect(id, user, dto, req);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @Patch(':id/resolve')
  resolve(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: ResolveReturnDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.returnsService.resolve(id, user, dto, req);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @Patch(':id/close')
  close(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: CloseReturnDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.returnsService.close(id, user, dto, req);
  }
}

@Controller('admin')
@Roles(Role.ADMIN, Role.STAFF, Role.FINANCE)
export class ReturnsAdminController {
  constructor(
    private readonly returnsService: ReturnsService,
    private readonly reportsService: ReturnsReportsService,
  ) {}

  @Get('suppliers/:id/defects')
  supplierDefects(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query() query: Record<string, string | undefined>,
  ) {
    return this.returnsService.supplierDefects(id, query);
  }

  @Get('reports/returns')
  reports(@Query() query: Record<string, string | undefined>) {
    return this.reportsService.summary(query);
  }
}
