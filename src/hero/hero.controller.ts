import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Req,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import { Request } from 'express';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Public } from '../common/decorators/public.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { CreateHeroSlideDto, UpdateHeroSlideDto } from './dto/hero-slide.dto';
import { HeroService } from './hero.service';

@Controller('hero-slides')
export class HeroController {
  constructor(private readonly heroService: HeroService) {}

  @Public()
  @Get()
  list() {
    return this.heroService.listPublic();
  }
}

@Controller('admin/hero-slides')
@Roles(Role.ADMIN, Role.STAFF)
export class AdminHeroController {
  constructor(private readonly heroService: HeroService) {}

  @Get()
  list() {
    return this.heroService.listAdmin();
  }

  @Post()
  create(@Body() dto: CreateHeroSlideDto, @CurrentUser('id') actorId: string, @Req() req: Request) {
    return this.heroService.create(dto, actorId, req);
  }

  @Patch(':id')
  update(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateHeroSlideDto,
    @CurrentUser('id') actorId: string,
    @Req() req: Request,
  ) {
    return this.heroService.update(id, dto, actorId, req);
  }

  @Delete(':id')
  remove(@Param('id', new ParseUUIDPipe()) id: string, @CurrentUser('id') actorId: string, @Req() req: Request) {
    return this.heroService.remove(id, actorId, req);
  }
}
