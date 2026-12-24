import { Controller, Get, Module, Query } from '@nestjs/common';
import { Role } from '@prisma/client';
import { Public } from '../common/decorators/public.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { SearchKeywordsService } from './search-keywords.service';

@Controller('search')
export class SearchKeywordsController {
  constructor(private readonly searchKeywords: SearchKeywordsService) {}

  /** Public, cached list of real trending searches for the search idle state. */
  @Public()
  @Get('popular')
  popular(@Query('limit') limit?: string) {
    return this.searchKeywords.popular(Number(limit) || 6);
  }
}

@Controller('admin/search-keywords')
@Roles(Role.ADMIN, Role.STAFF)
export class AdminSearchKeywordsController {
  constructor(private readonly searchKeywords: SearchKeywordsService) {}

  /** Ranked keyword analytics for the admin dashboard. */
  @Get()
  insights(@Query('range') range?: string, @Query('limit') limit?: string) {
    return this.searchKeywords.insights(range, limit);
  }
}

@Module({
  controllers: [SearchKeywordsController, AdminSearchKeywordsController],
  providers: [SearchKeywordsService],
  exports: [SearchKeywordsService],
})
export class SearchKeywordsModule {}
