import { Controller, Get, Param, Patch, Query, Req } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { AdminRequest } from '../../auth/admin-session.guard';
import { AdminRoles } from '../../auth/admin-roles.decorator';
import { OfficialAnnouncementService } from '../service/official-announcement.service';

@ApiTags('Admin Crawl')
@ApiBearerAuth()
@ApiResponse({ status: 401, description: '유효한 access JWT가 없습니다.' })
@ApiResponse({
  status: 403,
  description: '관리자 권한 또는 요청 출처가 허용되지 않았습니다.',
})
@Controller('admin/crawl/official-announcements')
export class OfficialAnnouncementController {
  constructor(private readonly announcements: OfficialAnnouncementService) {}

  @Get()
  @AdminRoles('viewer')
  @ApiOperation({
    summary: '공식 SNS 발표 검토 목록',
    description:
      'viewer 이상. 축제 공식 인스타그램 게시물에서 감지한 타임테이블·라인업·일정 변경 발표를 최신순으로 최대 100개 조회합니다. 공개 데이터는 바꾸지 않습니다.',
  })
  @ApiQuery({ name: 'status', required: false, enum: ['open', 'acknowledged'] })
  list(@Query('status') status?: string) {
    return this.announcements.list(status);
  }

  @Patch(':festivalId/:mediaId/acknowledge')
  @AdminRoles('editor')
  @ApiOperation({
    summary: '공식 SNS 발표 확인 처리',
    description:
      'editor 이상. 발표를 기존 검증 경로(시간표 검토 승인·출연진·개최 상태)로 반영했거나 반영할 필요가 없을 때 확인 처리합니다.',
  })
  acknowledge(
    @Param('festivalId') festivalId: string,
    @Param('mediaId') mediaId: string,
    @Req() req: AdminRequest,
  ) {
    return this.announcements.acknowledge(festivalId, mediaId, req.admin!.id);
  }
}
