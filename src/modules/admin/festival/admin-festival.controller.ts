import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Put,
  Req,
} from '@nestjs/common';
import {
  ApiBody,
  ApiBearerAuth,
  ApiHeader,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Request } from 'express';
import { AdminRoles } from '../auth/admin-roles.decorator';
import {
  ADMIN_DESIGNATIONS,
  AdminFestivalService,
} from './admin-festival.service';
import { AutoPublishVerifiedService } from './auto-publish-verified.service';

type AdminRequest = Request & { admin?: { id: string } };

const festivalDay = {
  date: '2026-10-24',
  startsAt: '2026-10-24T12:00:00+09:00',
  endsAt: '2026-10-24T23:00:00+09:00',
};

/** 셔틀 정류장·역 좌표. 앱이 현재 위치에서 걸어가는 시간을 계산한다. */
const stationPointSchema = {
  type: 'object',
  nullable: true,
  required: ['latitude', 'longitude'],
  properties: {
    latitude: { type: 'number', minimum: -90, maximum: 90 },
    longitude: { type: 'number', minimum: -180, maximum: 180 },
  },
};

const draftExample = {
  id: 'fst_01234567',
  name: '가을 음악 축제',
  venue: '서울 올림픽공원',
  timezone: 'Asia/Seoul',
  days: [festivalDay],
  thumbUrl: null,
  ticketLinks: [],
  flagsEnabled: false,
  stages: [],
  sets: [],
  zones: [],
  flags: [],
  checklist: [],
  rules: [],
  directions: {
    shuttle: null,
    transit: null,
    parking: null,
    memo: null,
    lastShuttleAt: null,
    lastTrainAt: null,
    lastDepartures: [],
    mapLinks: { naver: null, kakao: null },
    location: null,
    source: {
      name: '관리자 입력',
      url: null,
      verifiedAt: '2026-10-20T09:00:00Z',
    },
  },
  mapImageUrl: null,
  mapAspect: null,
  mapStages: [],
  source: {
    name: '관리자 입력',
    url: null,
    verifiedAt: '2026-10-20T09:00:00Z',
  },
  draftVersion: 1,
  draftUpdatedAt: '2026-10-20T09:00:00Z',
  draftUpdatedBy: 'adm_01234567',
  warnings: [],
};

const sourceWarningExample =
  '출처 확인 시각이 7일을 지났습니다. 최신 정보를 확인해 주세요.';

const versionResult = {
  packVersion: 1,
  etag: '"v1"',
  pushedDevices: 0,
};

const draftResponse = {
  type: 'object' as const,
  description:
    '현재 축제 문서와 초안 버전, 마지막 수정 정보. 출처 확인 후 7일을 초과하면 warnings에 경고가 포함됩니다.',
  example: draftExample,
};

const versionResponse = {
  type: 'object' as const,
  example: versionResult,
};

const draftHeader = {
  name: 'If-Match',
  required: true,
  description:
    'GET /admin/festivals/{id}/draft에서 받은 draftVersion을 `"d1"` 형식으로 전달합니다. 버전이 바뀌면 412와 최신 초안을 반환합니다.',
  schema: { type: 'string', example: '"d1"' },
};

const festivalId = {
  name: 'id',
  description: '축제 ID (`fst_` 접두사)',
  example: 'fst_01234567',
};

@ApiTags('Admin Festivals')
@ApiBearerAuth()
@ApiResponse({
  status: 401,
  description: '유효한 access JWT가 없습니다.',
})
@ApiResponse({ status: 403, description: '필요한 관리자 역할이 없습니다.' })
@Controller('admin/festivals')
export class AdminFestivalController {
  constructor(
    private readonly service: AdminFestivalService,
    private readonly autoPublish: AutoPublishVerifiedService,
  ) {}

  @Get()
  @ApiOperation({
    summary: '관리자 축제 목록',
    description:
      '최근 생성 순서로 포스터 URL, 초안·발행 버전과 열린 크롤 제안 수를 조회합니다. 관리자 권한이 필요합니다.',
  })
  @ApiResponse({
    status: 200,
    description: '축제 목록',
    schema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object',
            required: [
              'id',
              'name',
              'venue',
              'days',
              'thumbUrl',
              'draftVersion',
              'publishedVersion',
              'openProposals',
            ],
            properties: {
              id: { type: 'string' },
              name: { type: 'string' },
              venue: { type: 'string' },
              days: { type: 'array', items: { type: 'object' } },
              thumbUrl: {
                type: 'string',
                nullable: true,
                description:
                  'HTTPS 포스터 URL 또는 /api/v1/로 시작하는 보관 이미지 경로',
              },
              draftVersion: { type: 'integer' },
              publishedVersion: { type: 'integer' },
              openProposals: { type: 'integer' },
            },
          },
        },
      },
      example: {
        items: [
          {
            id: 'fst_01234567',
            name: '가을 음악 축제',
            venue: '서울 올림픽공원',
            days: [festivalDay],
            thumbUrl: 'https://example.com/poster.webp',
            draftVersion: 1,
            publishedVersion: 0,
            openProposals: 0,
          },
        ],
      },
    },
  })
  list() {
    return this.service.list();
  }

  @AdminRoles('editor')
  @Post()
  @ApiOperation({
    summary: '축제 초안 생성',
    description:
      'editor 이상이 이름·장소·1~32일의 일정을 입력합니다. `Asia/Seoul` 시간대와 빈 무대·공연·존을 가진 초안 버전 1을 생성합니다.',
  })
  @ApiBody({
    description:
      '날짜는 오름차순, 시작·종료는 초 단위 ISO 8601 시각(UTC 오프셋 포함)입니다. 하루 최대 18시간입니다.',
    schema: {
      type: 'object',
      required: ['name', 'venue', 'days'],
      properties: {
        name: {
          type: 'string',
          minLength: 1,
          maxLength: 60,
          description: '축제명',
        },
        venue: {
          type: 'string',
          minLength: 1,
          maxLength: 80,
          description: '장소',
        },
        days: {
          type: 'array',
          minItems: 1,
          maxItems: 32,
          items: {
            type: 'object',
            required: ['date', 'startsAt', 'endsAt'],
            properties: {
              date: { type: 'string', format: 'date' },
              startsAt: { type: 'string', format: 'date-time' },
              endsAt: { type: 'string', format: 'date-time' },
            },
          },
        },
      },
      example: {
        name: '가을 음악 축제',
        venue: '서울 올림픽공원',
        days: [festivalDay],
      },
    },
  })
  @ApiResponse({
    status: 201,
    description: '생성된 초안',
    schema: draftResponse,
  })
  @ApiResponse({
    status: 400,
    description:
      '이름·장소·일정 검증 실패. `VALIDATION`과 errors 배열을 반환합니다.',
  })
  create(
    @Body() body: { name: string; venue: string; days: unknown[] },
    @Req() request: AdminRequest,
  ) {
    return this.service.create(body, request.admin?.id ?? null);
  }

  @AdminRoles('editor')
  @Post('discovered/:id/import')
  @ApiOperation({
    summary: '발견된 축제를 관리 초안으로 가져오기',
    description:
      '공개 발견 카탈로그의 축제 ID·이름·장소·출처·이미지·티켓 링크와 eventPeriod를 서버에서 확인해 같은 ID의 비공개 관리 초안을 만듭니다. 요청 본문 생략 또는 {}·{ "days": [] }는 시각이 없는 미완성 초안입니다. 검증된 공연 시각을 알고 있으면 기존 { "days": [{ "date", "startsAt", "endsAt" }] }도 허용합니다. eventPeriod는 서버 원본 기준이며 요청으로 수정할 수 없습니다. 발행에는 검증된 시각·무대·세트가 필요합니다.',
  })
  @ApiParam({
    name: 'id',
    description: '공개 축제 목록에서 받은 발견 축제 ID',
    example: 'fst_0123456789abcdef',
  })
  @ApiBody({
    required: false,
    schema: {
      type: 'object',
      properties: {
        days: {
          type: 'array',
          minItems: 0,
          maxItems: 32,
          description:
            '생략/빈 배열은 날짜만 저장합니다. 시각을 입력할 때 첫날과 마지막 날은 발견 축제의 날짜 범위와 같아야 합니다.',
          items: {
            type: 'object',
            required: ['date', 'startsAt', 'endsAt'],
            properties: {
              date: { type: 'string', format: 'date' },
              startsAt: { type: 'string', format: 'date-time' },
              endsAt: { type: 'string', format: 'date-time' },
            },
          },
        },
      },
      example: {},
    },
  })
  @ApiResponse({
    status: 201,
    description: '생성된 관리 초안',
    schema: draftResponse,
  })
  @ApiResponse({ status: 400, description: '날짜 범위 또는 초안 검증 실패' })
  @ApiResponse({ status: 404, description: '발견 축제가 존재하지 않음' })
  @ApiResponse({
    status: 409,
    description: '해당 ID의 관리 축제가 이미 존재함',
  })
  importDiscovered(
    @Param('id') id: string,
    @Body() body: { days?: unknown[] } | undefined,
    @Req() request: AdminRequest,
  ) {
    return this.service.importDiscovered(id, body, request.admin?.id ?? null);
  }

  @Get('duplicate-candidates')
  @ApiOperation({
    summary: '같은 행사 중복 후보',
    description:
      '수집 카탈로그에서 티켓 종류 표기를 뺀 이름이 같고 기간이 겹치는데 아직 별칭으로 묶지 않은 항목입니다. confidence는 장소까지 같으면 high, 아니면 review입니다. 확인한 후보는 별칭으로 추가합니다.',
  })
  duplicateCandidates() {
    return this.service.duplicateCandidates();
  }

  @Get(':id/draft')
  @ApiOperation({
    summary: '축제 초안 조회',
    description:
      '수정에 필요한 현재 초안과 draftVersion을 조회합니다. 수정 요청의 If-Match에는 `"d{draftVersion}"`을 넣습니다.',
  })
  @ApiParam(festivalId)
  @ApiResponse({ status: 200, description: '현재 초안', schema: draftResponse })
  @ApiResponse({ status: 404, description: '축제를 찾을 수 없습니다.' })
  draft(@Param('id') id: string) {
    return this.service.getDraft(id);
  }

  @AdminRoles('editor')
  @Patch(':id/draft')
  @ApiOperation({
    summary: '축제 초안 부분 수정',
    description:
      'editor 이상이 JSON Merge Patch 객체로 초안을 수정합니다. 허용 필드만 입력할 수 있으며 null은 중첩 속성을 삭제합니다. 유효한 수정마다 draftVersion이 1 증가합니다.',
  })
  @ApiParam(festivalId)
  @ApiHeader(draftHeader)
  @ApiBody({
    description:
      '수정할 필드만 보냅니다. 허용 필드: name, venue, timezone, days, thumbUrl, ticketLinks, officialInstagramUrl, flagsEnabled, source, stages, sets, zones, flags, directions, checklist, rules, mapImageUrl, mapAspect, mapStages. 존에 지도 영역(`area`)이 있으면 `mapAspect`(지도 너비/높이)가 필요합니다. 날짜 전용 초안은 days=[]를 유지할 수 있고, 발행하려면 검증된 시각·무대·세트가 필요합니다. eventPeriod는 수정할 수 없습니다.',
    schema: {
      type: 'object',
      minProperties: 1,
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 60 },
        venue: { type: 'string', minLength: 1, maxLength: 80 },
        timezone: { type: 'string', enum: ['Asia/Seoul'] },
        days: {
          type: 'array',
          minItems: 0,
          maxItems: 32,
          description:
            '날짜 전용 eventPeriod 초안은 빈 배열을 허용합니다. 시각이 있는 날짜는 최대 32개입니다.',
          items: { type: 'object' },
        },
        thumbUrl: { type: 'string', nullable: true, format: 'uri' },
        ticketLinks: {
          type: 'array',
          maxItems: 5,
          items: {
            type: 'object',
            required: ['label', 'url'],
            properties: {
              label: { type: 'string', maxLength: 20 },
              url: { type: 'string', format: 'uri' },
            },
          },
        },
        officialInstagramUrl: {
          type: 'string',
          nullable: true,
          format: 'uri',
          description:
            '축제 공식 Instagram 프로필 주소(https://www.instagram.com/<계정>/). 공식 소식을 가져오는 데 씁니다. null이면 지웁니다.',
        },
        flagsEnabled: { type: 'boolean' },
        source: { type: 'object' },
        stages: { type: 'array', maxItems: 8, items: { type: 'object' } },
        sets: { type: 'array', maxItems: 400, items: { type: 'object' } },
        zones: { type: 'array', maxItems: 40, items: { type: 'object' } },
        flags: { type: 'array', maxItems: 200, items: { type: 'object' } },
        directions: {
          type: 'object',
          description:
            '가는 길 안내. location은 확인된 장소의 위도·경도와 HTTPS 출처를 함께 입력합니다. shuttle·transit의 location은 셔틀 정류장·역의 위도·경도입니다.',
          properties: {
            shuttle: {
              type: 'object',
              nullable: true,
              properties: { location: stationPointSchema },
            },
            transit: {
              type: 'object',
              nullable: true,
              properties: { location: stationPointSchema },
            },
            location: {
              type: 'object',
              nullable: true,
              required: ['latitude', 'longitude', 'label', 'source'],
              properties: {
                latitude: { type: 'number', minimum: -90, maximum: 90 },
                longitude: { type: 'number', minimum: -180, maximum: 180 },
                label: { type: 'string', minLength: 1, maxLength: 80 },
                source: {
                  type: 'object',
                  required: ['name', 'url', 'verifiedAt'],
                  properties: {
                    name: { type: 'string' },
                    url: { type: 'string', format: 'uri' },
                    verifiedAt: { type: 'string', format: 'date-time' },
                  },
                },
              },
            },
          },
        },
        checklist: { type: 'array', maxItems: 40, items: {} },
        rules: { type: 'array', maxItems: 20, items: {} },
        mapImageUrl: { type: 'string', nullable: true, format: 'uri' },
        mapAspect: { type: 'number', nullable: true },
        mapStages: {
          type: 'array',
          maxItems: 8,
          description:
            '존 지도의 무대 머리글(무대 이름·지금 공연) 줄. 무대 ID와 지도 왼쪽 위 기준 0~1 좌표·너비',
          items: {
            type: 'object',
            required: ['stageId', 'x', 'y', 'w'],
            properties: {
              stageId: { type: 'string', example: 'stg_rivet' },
              x: { type: 'number', minimum: 0, maximum: 1 },
              y: { type: 'number', minimum: 0, maximum: 1 },
              w: { type: 'number', minimum: 0, maximum: 1 },
            },
          },
        },
      },
      example: {
        stages: [{ id: 'stg_main', name: '메인 스테이지', order: 1 }],
        flagsEnabled: false,
      },
    },
  })
  @ApiResponse({
    status: 200,
    description:
      '수정된 초안. 출처 확인 후 7일을 초과하면 warnings에 경고가 포함됩니다.',
    schema: {
      type: 'object',
      example: {
        ...draftExample,
        stages: [{ id: 'stg_main', name: '메인 스테이지', order: 1 }],
        draftVersion: 2,
        warnings: [],
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: '허용되지 않는 필드 또는 초안 검증 실패',
  })
  @ApiResponse({ status: 404, description: '축제를 찾을 수 없습니다.' })
  @ApiResponse({
    status: 412,
    description:
      '초안 버전 충돌. 응답의 draft와 draftVersion을 확인해 다시 수정하세요.',
    schema: {
      type: 'object',
      example: {
        code: 'DRAFT_CONFLICT',
        message: '초안 버전이 변경되었습니다.',
        draft: draftExample,
        draftVersion: 2,
      },
    },
  })
  @ApiResponse({
    status: 428,
    description: 'If-Match 헤더가 없거나 `"d{draftVersion}"` 형식이 아닙니다.',
  })
  async patch(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() request: AdminRequest,
  ) {
    const result = await this.service.patch(
      id,
      body,
      ifMatch,
      request.admin?.id ?? null,
    );
    // 출연 취소·개최 상태 지정은 사람이 발행하지 않아도 자동 발행이 바로 팩에 반영한다.
    if (
      body &&
      typeof body === 'object' &&
      ADMIN_DESIGNATIONS.some((key) => key in body)
    )
      this.autoPublish.requestAfterCrawl();
    return result;
  }

  @AdminRoles('editor')
  @Put(':id/draft/sets')
  @ApiOperation({
    summary: '공연 목록 전체 교체',
    description:
      'editor 이상이 공연 배열을 통째로 교체합니다. 각 공연의 stageId는 초안의 무대를 참조해야 하며, 시간은 축제 일정 안에 있어야 하고 같은 무대에서 겹치면 안 됩니다. imageUrl은 서버에 보관한 출연진 WebP 경로만 허용합니다.',
  })
  @ApiParam(festivalId)
  @ApiHeader(draftHeader)
  @ApiBody({
    description: '객체가 아닌 JSON 배열 자체를 보냅니다. 최대 400개.',
    schema: {
      type: 'array',
      maxItems: 400,
      items: {
        type: 'object',
        required: ['stageId', 'artist', 'startsAt', 'endsAt'],
        properties: {
          stageId: { type: 'string', example: 'stg_main' },
          artist: { type: 'string', minLength: 1, maxLength: 60 },
          startsAt: { type: 'string', format: 'date-time' },
          endsAt: { type: 'string', format: 'date-time' },
          imageUrl: {
            type: 'string',
            nullable: true,
            example:
              '/api/v1/festivals/images/00000000-0000-4000-8000-000000000001.webp',
          },
        },
      },
      example: [
        {
          stageId: 'stg_main',
          artist: '봄빛 밴드',
          startsAt: '2026-10-24T13:00:00+09:00',
          endsAt: '2026-10-24T14:00:00+09:00',
        },
      ],
    },
  })
  @ApiResponse({
    status: 200,
    description:
      '교체된 초안. 출처 확인 후 7일을 초과하면 warnings에 경고가 포함됩니다.',
    schema: {
      type: 'object',
      example: {
        ...draftExample,
        draftVersion: 2,
        sets: [
          {
            stageId: 'stg_main',
            artist: '봄빛 밴드',
            startsAt: '2026-10-24T13:00:00+09:00',
            endsAt: '2026-10-24T14:00:00+09:00',
          },
        ],
        warnings: [],
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: '배열·무대 참조·공연 시간 검증 실패',
  })
  @ApiResponse({ status: 404, description: '축제를 찾을 수 없습니다.' })
  @ApiResponse({
    status: 412,
    description: '초안 버전 충돌. 최신 draft와 draftVersion을 반환합니다.',
  })
  @ApiResponse({
    status: 428,
    description: 'If-Match 헤더 누락 또는 형식 오류',
  })
  sets(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() request: AdminRequest,
  ) {
    return this.service.replaceArray(
      id,
      'sets',
      body,
      ifMatch,
      request.admin?.id ?? null,
    );
  }

  @AdminRoles('editor')
  @Put(':id/draft/zones')
  @ApiOperation({
    summary: '존 목록 전체 교체',
    description:
      'editor 이상이 지도 존 배열을 통째로 교체합니다. 존 ID는 `zon_`으로 시작하고 x·y 좌표는 0~1 범위입니다. 존 지도에 그릴 영역 `area`(x·y·w·h, 0~1, 지도 밖으로 나가지 않음)와 영역 오른쪽 위 표지 `landmark`(1~12자)는 선택입니다.',
  })
  @ApiParam(festivalId)
  @ApiHeader(draftHeader)
  @ApiBody({
    description: '객체가 아닌 JSON 배열 자체를 보냅니다. 최대 40개.',
    schema: {
      type: 'array',
      maxItems: 40,
      items: {
        type: 'object',
        required: ['id', 'name', 'x', 'y'],
        properties: {
          id: { type: 'string', example: 'zon_food' },
          name: { type: 'string', minLength: 1, maxLength: 20 },
          x: { type: 'number', minimum: 0, maximum: 1 },
          y: { type: 'number', minimum: 0, maximum: 1 },
          kind: {
            type: 'string',
            nullable: true,
            description: '존 카드 보조 문구(예: 무대 앞, 슬램, 출입구)',
          },
          area: {
            type: 'object',
            nullable: true,
            required: ['x', 'y', 'w', 'h'],
            properties: {
              x: { type: 'number', minimum: 0, maximum: 1 },
              y: { type: 'number', minimum: 0, maximum: 1 },
              w: {
                type: 'number',
                minimum: 0,
                maximum: 1,
                description: '0보다 커야 함',
              },
              h: {
                type: 'number',
                minimum: 0,
                maximum: 1,
                description: '0보다 커야 함',
              },
            },
          },
          landmark: {
            type: 'string',
            nullable: true,
            minLength: 1,
            maxLength: 12,
            example: 'TENT 무대',
          },
        },
      },
      example: [
        {
          id: 'zon_food',
          name: '푸드존',
          x: 0.35,
          y: 0.68,
          kind: '휴식',
          area: { x: 0.53, y: 0.5, w: 0.44, h: 0.27 },
          landmark: null,
        },
      ],
    },
  })
  @ApiResponse({
    status: 200,
    description:
      '교체된 초안. 출처 확인 후 7일을 초과하면 warnings에 경고가 포함됩니다.',
    schema: {
      type: 'object',
      example: {
        ...draftExample,
        draftVersion: 2,
        zones: [{ id: 'zon_food', name: '푸드존', x: 0.35, y: 0.68 }],
        warnings: [],
      },
    },
  })
  @ApiResponse({ status: 400, description: '배열·존 ID·좌표 검증 실패' })
  @ApiResponse({ status: 404, description: '축제를 찾을 수 없습니다.' })
  @ApiResponse({
    status: 412,
    description: '초안 버전 충돌. 최신 draft와 draftVersion을 반환합니다.',
  })
  @ApiResponse({
    status: 428,
    description: 'If-Match 헤더 누락 또는 형식 오류',
  })
  zones(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() request: AdminRequest,
  ) {
    return this.service.replaceArray(
      id,
      'zones',
      body,
      ifMatch,
      request.admin?.id ?? null,
    );
  }

  @Get(':id/draft/diff')
  @ApiOperation({
    summary: '발행본과 초안 비교',
    description:
      '마지막 발행 팩과 현재 초안을 최상위 필드 단위로 비교합니다. 발행 전에는 빈 객체와 비교합니다.',
  })
  @ApiParam(festivalId)
  @ApiResponse({
    status: 200,
    description: '변경 필드의 JSON Pointer 경로와 이전·현재 값',
    schema: {
      type: 'object',
      example: {
        items: [
          { path: '/name', before: '가을 축제', after: '가을 음악 축제' },
        ],
      },
    },
  })
  @ApiResponse({ status: 404, description: '축제를 찾을 수 없습니다.' })
  diff(@Param('id') id: string) {
    return this.service.diff(id);
  }

  @AdminRoles('editor')
  @Post(':id/publish')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: '축제 팩 발행',
    description:
      'editor 이상이 검토한 초안을 새 팩 버전으로 발행합니다. GET /admin/festivals/{id}/draft의 draftVersion을 `If-Match: "d{draftVersion}"`으로 보내야 하며, 초안이 바뀌면 최신 초안과 함께 412를 반환합니다. 무대가 최소 1개 필요하고 Brotli 압축 팩은 200KB 이하여야 합니다. 출처 확인 후 7일이 지나면 warnings를 반환하지만 발행은 허용합니다. pushedDevices는 배경 푸시 작업을 큐에 등록한 기기 수이며 실제 수신 수가 아닙니다.',
  })
  @ApiParam(festivalId)
  @ApiHeader(draftHeader)
  @ApiBody({
    required: false,
    description:
      '발행 기록 메모. 생략하거나 빈 객체를 보내면 빈 문자열로 기록합니다.',
    schema: {
      type: 'object',
      properties: { note: { type: 'string', maxLength: 500 } },
      example: { note: '최종 공연 시간표 반영' },
    },
  })
  @ApiResponse({
    status: 200,
    description:
      '새 팩 버전과 ETag, 배경 푸시 작업이 등록된 기기 수, 출처 경고',
    schema: {
      ...versionResponse,
      example: { ...versionResult, warnings: [sourceWarningExample] },
    },
  })
  @ApiResponse({
    status: 400,
    description: '메모·발행 초안 검증 실패 또는 압축 팩 200KB 초과',
  })
  @ApiResponse({ status: 404, description: '축제를 찾을 수 없습니다.' })
  @ApiResponse({
    status: 412,
    description: '검토한 초안 버전이 변경되었습니다.',
  })
  @ApiResponse({ status: 428, description: 'If-Match 초안 버전이 필요합니다.' })
  publish(
    @Param('id') id: string,
    @Body() body: { note?: string },
    @Headers('if-match') ifMatch: string | undefined,
    @Req() request: AdminRequest,
  ) {
    return this.service.publish(
      id,
      body?.note ?? '',
      ifMatch,
      request.admin?.id ?? null,
    );
  }

  @Get(':id/versions')
  @ApiOperation({
    summary: '발행 버전 이력 조회',
    description:
      '최신 발행 버전부터 이력을 반환합니다. 원본 팩 본문은 포함하지 않습니다.',
  })
  @ApiParam(festivalId)
  @ApiResponse({
    status: 200,
    description: '발행 이력',
    schema: {
      type: 'object',
      example: {
        items: [
          {
            packVersion: 1,
            publishedAt: '2026-10-20T09:00:00Z',
            publishedBy: 'adm_01234567',
            note: '최종 공연 시간표 반영',
            sizeBytes: 4096,
          },
        ],
      },
    },
  })
  @ApiResponse({ status: 404, description: '축제를 찾을 수 없습니다.' })
  versions(@Param('id') id: string) {
    return this.service.versionsList(id);
  }

  @AdminRoles('owner')
  @Post(':id/rollback')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: '이전 팩을 새 버전으로 재발행',
    description:
      'owner만 사용할 수 있습니다. 지정한 이전 팩의 내용을 복원해 현재 발행 버전 다음 번호로 새 팩을 발행합니다. 초안은 변경하지 않습니다.',
  })
  @ApiParam(festivalId)
  @ApiBody({
    description: '복원할 기존 발행 버전',
    schema: {
      type: 'object',
      required: ['toVersion'],
      properties: { toVersion: { type: 'integer', minimum: 1 } },
      example: { toVersion: 1 },
    },
  })
  @ApiResponse({
    status: 200,
    description: '재발행된 새 팩 버전과 ETag',
    schema: versionResponse,
  })
  @ApiResponse({
    status: 400,
    description: 'toVersion이 양의 정수가 아니거나 압축 팩 200KB 초과',
  })
  @ApiResponse({
    status: 404,
    description: '축제 또는 대상 발행 버전을 찾을 수 없습니다.',
  })
  rollback(
    @Param('id') id: string,
    @Body() body: { toVersion: number },
    @Req() request: AdminRequest,
  ) {
    return this.service.rollback(
      id,
      body?.toVersion,
      request.admin?.id ?? null,
    );
  }
}
