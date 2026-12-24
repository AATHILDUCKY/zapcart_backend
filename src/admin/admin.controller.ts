import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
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
import { MainAdminOnly, Roles } from '../common/decorators/roles.decorator';
import { AdminService } from './admin.service';
import { CreateAdminUserDto, EmailTestDto, UpdateAdminUserDto, UpdateCustomerDto } from './dto/admin.dto';

@Controller('admin')
@Roles(Role.ADMIN, Role.STAFF)
export class AdminController {
  constructor(private readonly adminService: AdminService) {}


  @Roles(Role.ADMIN)
  @MainAdminOnly()
  @Get('users')
  listUsers(@Query() query: Record<string, string | undefined>) {
    return this.adminService.listUsers(query);
  }

  @Roles(Role.ADMIN)
  @MainAdminOnly()
  @Post('users')
  createUser(
    @Body() dto: CreateAdminUserDto,
    @CurrentUser('id') actorId: string,
    @Req() req: Request,
  ) {
    return this.adminService.createUser(dto, actorId, req);
  }

  @Roles(Role.ADMIN)
  @MainAdminOnly()
  @Patch('users/:id')
  updateUser(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateAdminUserDto,
    @CurrentUser('id') actorId: string,
    @Req() req: Request,
  ) {
    return this.adminService.updateUser(id, dto, actorId, req);
  }

  @Get('dashboard')
  dashboard() {
    return this.adminService.dashboard();
  }

  @Roles(Role.ADMIN)
  @MainAdminOnly()
  @Get('customers')
  listCustomers(@Query() query: Record<string, string | undefined>) {
    return this.adminService.listCustomers(query);
  }

  @Roles(Role.ADMIN)
  @MainAdminOnly()
  @Get('customers/:id')
  customerDetail(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.adminService.customerDetail(id);
  }

  @Roles(Role.ADMIN)
  @MainAdminOnly()
  @Patch('customers/:id')
  updateCustomer(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateCustomerDto,
    @CurrentUser() actor: { id: string; role: Role },
    @Req() req: Request,
  ) {
    return this.adminService.updateCustomer(id, dto, actor.id, actor.role, req);
  }

  @Roles(Role.ADMIN)
  @MainAdminOnly()
  @Delete('users/:id')
  deleteUser(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser('id') actorId: string,
    @Req() req: Request,
  ) {
    return this.adminService.deleteUser(id, actorId, req);
  }

  @Roles(Role.ADMIN)
  @MainAdminOnly()
  @Get('audit-logs')
  auditLogs(@Query() query: Record<string, string | undefined>) {
    return this.adminService.listAuditLogs(query);
  }

  @Roles(Role.ADMIN)
  @MainAdminOnly()
  @HttpCode(HttpStatus.OK)
  @Post('email-test')
  sendTestEmail(
    @Body() dto: EmailTestDto,
    @CurrentUser('id') actorId: string,
    @Req() req: Request,
  ) {
    return this.adminService.sendTestEmail(dto, actorId, req);
  }
}
