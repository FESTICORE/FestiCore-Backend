import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  UploadedFile,
  UnauthorizedException,
  UseInterceptors,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiHeader,
  ApiOperation,
  ApiParam,
  ApiProperty,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { FileInterceptor } from '@nestjs/platform-express';
import { IsBoolean } from 'class-validator';
import type { Request, Response } from 'express';
import { AdminRoles } from '../admin/auth/admin-roles.decorator';
import type { AdminRequest } from '../admin/auth/admin-session.guard';
import { CurrentUser } from '../auth/decorator/current-user.decorator';
import { RequireCurrentTerms } from '../auth/decorator/require-current-terms.decorator';
import { Public } from '../auth/decorator/public.decorator';
import type { AuthUser } from '../auth/types/social-profile';
import { FlagsService } from './flags.service';

class BearerModeDto {
  @ApiProperty({
    description: '기수 모드 켜기(true)·끄기(false)',
    example: false,
  })
  @IsBoolean()
  enabled!: boolean;
}

@ApiTags('Flags')
@ApiParam({ name: 'flagId', description: '깃발 ID', example: 'flg_1234567890' })
@Controller('flags')
export class FlagsController {
  constructor(
    private readonly service: FlagsService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
  ) {}

  @RequireCurrentTerms()
  @Post(':flagId/photo')
  @HttpCode(200)
  @ApiBearerAuth()
  @ApiOperation({
    summary: '기수 사진 업로드',
    description:
      '기수 권한이 필요합니다. photo 파일을 WebP 원본과 썸네일로 변환하여 저장합니다. 최소 256×256인 JPEG, PNG 또는 HEIC/HEIF 파일을 최대 5MB까지 받습니다.',
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['photo'],
      properties: {
        photo: {
          type: 'string',
          format: 'binary',
          description:
            'JPEG, PNG 또는 HEIC/HEIF 이미지, 최소 256×256, 최대 5MB',
        },
      },
    },
  })
  @ApiResponse({
    status: 200,
    description: '저장된 사진과 썸네일의 API 경로',
    schema: {
      example: {
        photoUrl: '/api/v1/flags/flg_123/photo',
        thumbUrl: '/api/v1/flags/flg_123/thumbnail',
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: '파일 누락, 형식/크기 또는 이미지 처리 오류',
  })
  @ApiResponse({ status: 403, description: '기수 권한 없음' })
  @ApiResponse({
    status: 409,
    description:
      '사진이 동시에 변경됨, BEARER_MODE_OFF: 소유자가 기수 모드를 끔',
  })
  @ApiResponse({ status: 413, description: '원본 또는 변환된 사진 크기 초과' })
  @ApiResponse({ status: 415, description: '지원하지 않는 이미지 형식' })
  @UseInterceptors(
    FileInterceptor('photo', {
      limits: { fileSize: 5 * 1024 * 1024, files: 1 },
    }),
  )
  uploadPhoto(
    @Param('flagId') id: string,
    @CurrentUser() user: AuthUser,
    @UploadedFile() file?: { buffer: Buffer; mimetype: string },
  ) {
    return this.service.uploadPhoto(id, user.userId, file);
  }

  @Public()
  @Get(':flagId/photo')
  @ApiOperation({
    summary: '깃발 사진 조회',
    description:
      '발행된 축제의 숨김 처리되지 않은 깃발 사진을 image/webp로 반환합니다.',
  })
  @ApiResponse({
    status: 200,
    description: 'WebP 이미지',
    content: { 'image/webp': { schema: { type: 'string', format: 'binary' } } },
  })
  @ApiResponse({ status: 404, description: '사진이 없거나 공개되지 않은 깃발' })
  async photo(@Param('flagId') id: string, @Res() response: Response) {
    const bytes = await this.service.readPhoto(id, 'photo');
    response
      .set({
        'Content-Type': 'image/webp',
        'Cache-Control': 'public, max-age=60',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'X-Content-Type-Options': 'nosniff',
      })
      .send(bytes);
  }

  @Public()
  @Get(':flagId/thumbnail')
  @ApiOperation({
    summary: '깃발 썸네일 조회',
    description:
      '발행된 축제의 숨김 처리되지 않은 깃발 썸네일을 image/webp로 반환합니다.',
  })
  @ApiResponse({
    status: 200,
    description: 'WebP 썸네일',
    content: { 'image/webp': { schema: { type: 'string', format: 'binary' } } },
  })
  @ApiResponse({
    status: 404,
    description: '썸네일이 없거나 공개되지 않은 깃발',
  })
  async thumbnail(@Param('flagId') id: string, @Res() response: Response) {
    const bytes = await this.service.readPhoto(id, 'thumbnail');
    response
      .set({
        'Content-Type': 'image/webp',
        'Cache-Control': 'public, max-age=60',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'X-Content-Type-Options': 'nosniff',
      })
      .send(bytes);
  }

  // 아래 `:flagId` 패턴보다 먼저 선언해 `blocked`가 깃발 ID로 잡히지 않게 한다.
  @Get('blocked')
  @ApiBearerAuth()
  @ApiOperation({
    summary: '내가 차단한 사용자의 깃발 ID 목록',
    description:
      '내가 차단한 사용자가 기수 또는 소유자인 모든 깃발 ID입니다(축제 무관). 클라이언트가 축제 팩·지도·팔로우 목록에서 이 ID를 걸러냅니다.',
  })
  @ApiResponse({
    status: 200,
    description: '차단한 사용자의 깃발 ID 목록',
    schema: { example: { flagIds: ['flg_123', 'flg_456'] } },
  })
  @ApiResponse({ status: 401, description: '앱 access 토큰 없음 또는 만료' })
  async blocked(@CurrentUser() user: AuthUser) {
    return { flagIds: await this.service.blockedFlagIds(user.userId) };
  }

  @Get('blocked/list')
  @ApiBearerAuth()
  @ApiOperation({ summary: '차단한 깃발과 크루원 목록' })
  @ApiResponse({
    status: 200,
    schema: {
      example: {
        flags: [{ flagId: 'flg_123', name: '호락호락' }],
        crewMembers: [
          { userId: '00000000-0000-4000-8000-000000000001', nickname: '하나' },
        ],
      },
    },
  })
  blockedList(@CurrentUser() user: AuthUser) {
    return this.service.blockedList(user.userId);
  }

  @Delete('blocked/:flagId')
  @ApiBearerAuth()
  @HttpCode(204)
  @ApiOperation({
    summary: '깃발 한 개의 차단 해제',
    description: '기존 팔로우는 복원하지 않습니다.',
  })
  unblock(@Param('flagId') id: string, @CurrentUser() user: AuthUser) {
    return this.service.unblock(id, user.userId);
  }

  @Public()
  @Get(':flagId')
  @ApiOperation({
    summary: '공개 깃발 상세',
    description:
      '익명 조회가 가능합니다. 조회자가 차단한 깃발은 404 FLAG_BLOCKED로 응답합니다. 유효한 앱 access 토큰을 보내면 isFollowing, isBearer, isPinned가 채워집니다. 유효하지 않은 토큰은 익명 조회로 처리합니다. 소유자가 기수 모드를 끈 깃발은 기수가 아닌 조회자에게 status를 현장 정보 없는 예정 상태(status=scheduled, zoneId·activity null, updatedAt은 깃발 생성 시각)로 가립니다.',
  })
  @ApiResponse({
    status: 200,
    description:
      '깃발 프로필, 현장 상태, 팔로우/기수/대표 깃발 여부. 익명 조회의 세 여부는 null입니다.',
    schema: {
      example: {
        id: 'flg_123',
        name: '푸른 깃발',
        tags: ['sing'],
        bio: '함께 노래해요',
        followerCount: 3,
        planVisible: true,
        plan: [],
        homeZoneId: 'zone_a',
        status: {
          flagId: 'flg_123',
          status: 'scheduled',
          zoneId: null,
          zoneLabel: null,
          activity: null,
          updatedAt: '2026-10-21T00:00:00.000Z',
        },
        isFollowing: null,
        isBearer: null,
        isPinned: null,
        hidden: false,
      },
    },
  })
  @ApiResponse({
    status: 404,
    description: '발행되지 않았거나 비공개/숨김 처리된 깃발',
  })
  async detail(
    @Param('flagId') id: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    let userId: string | undefined;
    const token = request.headers.authorization?.match(/^Bearer (\S+)$/)?.[1];
    if (token) {
      try {
        const payload = await this.jwt.verifyAsync<{
          sub: string;
          typ: string;
        }>(token, { secret: this.config.get<string>('auth.jwt.accessSecret') });
        if (payload.typ === 'access') userId = payload.sub;
      } catch {
        /* Optional authentication: invalid tokens receive the anonymous response. */
      }
    }
    response.setHeader(
      'Cache-Control',
      userId ? 'private, no-store' : 'private, max-age=30',
    );
    response.vary('Authorization');
    return this.service.detail(id, userId);
  }

  @RequireCurrentTerms()
  @Put(':flagId/follow')
  @ApiBearerAuth()
  @ApiOperation({
    summary: '깃발 팔로우',
    description:
      '최대 100개까지 팔로우할 수 있습니다. 첫 팔로우는 대표 깃발도 지정합니다. 같은 멱등키의 동일 요청은 저장된 응답을 재생합니다.',
  })
  @ApiHeader({
    name: 'Idempotency-Key',
    description: '요청별 고유 키, 최대 128자. 24시간 보관',
    required: true,
    example: 'follow-flg-123-001',
  })
  @ApiResponse({
    status: 200,
    description: '팔로우 상태와 현재 팔로워 수',
    schema: {
      example: { flagId: 'flg_123', following: true, followerCount: 3 },
    },
  })
  @ApiResponse({ status: 400, description: '멱등키 누락 또는 길이 초과' })
  @ApiResponse({ status: 401, description: '앱 access 토큰 없음 또는 만료' })
  @ApiResponse({ status: 404, description: '공개되지 않은 깃발' })
  @ApiResponse({
    status: 409,
    description: '팔로우 100개 초과 또는 같은 멱등키로 다른 요청',
  })
  follow(
    @Param('flagId') id: string,
    @CurrentUser() user: AuthUser,
    @Headers('idempotency-key') key?: string,
  ) {
    if (!key || key.length > 128)
      throw new BadRequestException({
        code: 'VALIDATION',
        message: 'Idempotency-Key가 필요합니다.',
      });
    return this.service.follow(id, user.userId, key);
  }

  @Delete(':flagId/follow')
  @ApiBearerAuth()
  @ApiOperation({
    summary: '깃발 팔로우 해제',
    description:
      '팔로우를 해제합니다. 대표 깃발이었다면 최근 팔로우 깃발을 대표로 바꿉니다.',
  })
  @ApiResponse({
    status: 200,
    description: '해제 후 팔로우 상태와 팔로워 수',
    schema: {
      example: { flagId: 'flg_123', following: false, followerCount: 2 },
    },
  })
  @ApiResponse({ status: 401, description: '앱 access 토큰 없음 또는 만료' })
  @ApiResponse({ status: 404, description: '공개되지 않은 깃발' })
  unfollow(@Param('flagId') id: string, @CurrentUser() user: AuthUser) {
    return this.service.unfollow(id, user.userId);
  }

  @RequireCurrentTerms()
  @Post(':flagId/report')
  @HttpCode(202)
  @ApiBearerAuth()
  @ApiOperation({
    summary: '깃발 신고',
    description:
      '사용자당 깃발별로 한 번 신고할 수 있습니다. 신고가 3건 이상이면 깃발이 자동으로 숨김 처리됩니다.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['reason'],
      properties: {
        reason: {
          type: 'string',
          enum: ['fake', 'inappropriate', 'other'],
          description: '허위, 부적절, 기타',
        },
        note: {
          type: 'string',
          maxLength: 200,
          description: '선택 메모, 최대 200자',
        },
      },
      example: { reason: 'inappropriate', note: '부적절한 사진입니다.' },
    },
  })
  @ApiResponse({
    status: 202,
    description: '신고 접수',
    schema: { example: { reportId: 'report_123' } },
  })
  @ApiResponse({
    status: 400,
    description: '신고 사유 또는 메모가 올바르지 않음',
  })
  @ApiResponse({ status: 401, description: '앱 access 토큰 없음 또는 만료' })
  @ApiResponse({ status: 404, description: '공개되지 않은 깃발' })
  @ApiResponse({ status: 409, description: '이미 신고한 깃발' })
  report(
    @Param('flagId') id: string,
    @CurrentUser() user: AuthUser,
    @Body() body: unknown,
  ) {
    return this.service.report(id, user.userId, body);
  }

  @RequireCurrentTerms()
  @Post(':flagId/block')
  @HttpCode(200)
  @ApiBearerAuth()
  @ApiOperation({
    summary: '깃발 기수 차단',
    description:
      '깃발의 모든 기수(원래 기수와 공동 기수)를 차단합니다. 이미 차단한 사용자는 무시하는 멱등 요청입니다. 차단한 사용자의 깃발에 대한 내 팔로우는 같은 트랜잭션에서 지우고 followerCount와 대표 깃발을 맞춥니다.',
  })
  @ApiResponse({
    status: 200,
    description: '차단한 깃발과 내가 차단한 사용자의 전체 깃발 ID 목록',
    schema: {
      example: { flagId: 'flg_123', blockedFlagIds: ['flg_123', 'flg_456'] },
    },
  })
  @ApiResponse({
    status: 400,
    description: '내가 기수인 깃발(code: CANNOT_BLOCK_SELF)',
  })
  @ApiResponse({ status: 401, description: '앱 access 토큰 없음 또는 만료' })
  @ApiResponse({ status: 404, description: '공개되지 않은 깃발' })
  block(@Param('flagId') id: string, @CurrentUser() user: AuthUser) {
    return this.service.block(id, user.userId);
  }

  @Get(':flagId/bearer')
  @ApiBearerAuth()
  @ApiOperation({
    summary: '기수 전용 깃발 상세',
    description:
      '등록 코드로 권한을 얻은 기수에게 프로필, 공동 기수, 신고 수, 재시작 가능 상태를 반환합니다. 응답은 저장하지 않습니다.',
  })
  @ApiResponse({
    status: 200,
    description: '기수 전용 프로필과 운영 상태. Cache-Control: no-store',
    schema: {
      type: 'object',
      properties: {
        lastPlace: {
          type: 'object',
          nullable: true,
          description:
            '깃발이 ended일 때 오늘(KST) 남긴 마지막 위치. 그 밖의 상태이거나 기록이 없으면 null. 발행본에서 빠진 zoneId도 그대로 보냅니다.',
          properties: {
            zoneId: { type: 'string', nullable: true },
            zoneLabel: { type: 'string', nullable: true },
          },
          example: { zoneId: 'zone_a', zoneLabel: null },
        },
      },
    },
  })
  @ApiResponse({ status: 401, description: '앱 access 토큰 없음 또는 만료' })
  @ApiResponse({ status: 403, description: '기수 권한 없음' })
  @ApiResponse({ status: 404, description: '공개되지 않은 깃발' })
  bearer(
    @Param('flagId') id: string,
    @CurrentUser() user: AuthUser,
    @Res({ passthrough: true }) response: Response,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    return this.service.bearerView(id, user.userId);
  }

  @RequireCurrentTerms()
  @Patch(':flagId')
  @ApiBearerAuth()
  @ApiOperation({
    summary: '기수 프로필 수정',
    description:
      '기수가 보낸 필드만 수정합니다. 빈 객체와 미허용 필드는 거절합니다. plan의 셋 ID와 homeZoneId는 발행된 축제 데이터에 있어야 합니다.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        name: { type: 'string', minLength: 2, maxLength: 20 },
        bio: { type: 'string', nullable: true, maxLength: 60 },
        tags: {
          type: 'array',
          minItems: 1,
          maxItems: 3,
          uniqueItems: true,
          items: {
            type: 'string',
            enum: ['slam', 'sing', 'train', 'calm', 'newbie'],
          },
        },
        plan: {
          type: 'array',
          maxItems: 30,
          uniqueItems: true,
          items: { type: 'string' },
          description: '발행된 축제의 셋 ID',
        },
        planVisible: { type: 'boolean' },
        homeZoneId: {
          type: 'string',
          nullable: true,
          description: '발행된 축제의 존 ID',
        },
      },
      additionalProperties: false,
      example: {
        name: '푸른 깃발',
        tags: ['sing'],
        planVisible: true,
        homeZoneId: 'zone_a',
      },
    },
  })
  @ApiResponse({ status: 200, description: '수정된 공개 프로필' })
  @ApiResponse({
    status: 400,
    description:
      '빈 요청, 미허용 필드, 길이/값 제약 위반 또는 존재하지 않는 셋 ID',
  })
  @ApiResponse({ status: 401, description: '앱 access 토큰 없음 또는 만료' })
  @ApiResponse({ status: 403, description: '기수 권한 없음' })
  @ApiResponse({ status: 404, description: '깃발/축제/존을 찾을 수 없음' })
  @ApiResponse({
    status: 409,
    description:
      '이미 사용 중인 깃발 이름, BEARER_MODE_OFF: 소유자가 기수 모드를 끔',
  })
  patch(
    @Param('flagId') id: string,
    @CurrentUser() user: AuthUser,
    @Body() body: unknown,
  ) {
    return this.service.patch(id, user.userId, body);
  }

  @RequireCurrentTerms()
  @Post(':flagId/festival-transfer')
  @HttpCode(200)
  @ApiBearerAuth()
  @ApiOperation({
    summary: '깃발 축제 이동',
    description:
      '원래 기수가 기존 깃발을 다른 발행 축제로 옮깁니다. flagId·이름·소개·태그·사진·팔로워는 유지하고, 이전 축제에 묶인 plan·homeZoneId와 현장 상태(scheduled, zoneId·activity null)는 초기화합니다. 공동 기수가 있는 깃발은 옮길 수 없습니다. 이전·새 축제 팩과 라이브를 함께 갱신합니다. 같은 멱등키의 동일 요청은 저장된 응답을 재생합니다.',
  })
  @ApiHeader({
    name: 'Idempotency-Key',
    description: '요청별 고유 키, 최대 128자. 24시간 보관',
    required: true,
    example: 'transfer-flg-123-001',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['fromFestivalId', 'toFestivalId'],
      additionalProperties: false,
      properties: {
        fromFestivalId: {
          type: 'string',
          description: '깃발의 현재 축제 ID. 다르면 409 FESTIVAL_MISMATCH',
        },
        toFestivalId: { type: 'string', description: '옮길 발행 축제 ID' },
      },
      example: { fromFestivalId: 'fst_old', toFestivalId: 'fst_new' },
    },
  })
  @ApiResponse({
    status: 200,
    description: '같은 flagId와 옮긴 뒤 기수 시점 프로필',
    schema: {
      example: {
        flagId: 'flg_123',
        previousFestivalId: 'fst_old',
        festivalId: 'fst_new',
        flag: {
          id: 'flg_123',
          name: '푸른 깃발',
          thumbUrl: null,
          photoUrl: null,
          tags: ['sing'],
          bio: '함께 노래해요',
          followerCount: 12,
          planVisible: true,
          plan: [],
          homeZoneId: null,
        },
      },
    },
  })
  @ApiResponse({
    status: 400,
    description:
      'VALIDATION: 멱등키 누락, fromFestivalId·toFestivalId 누락·미허용 필드, 같은 축제',
  })
  @ApiResponse({ status: 401, description: '앱 access 토큰 없음 또는 만료' })
  @ApiResponse({
    status: 403,
    description:
      'FLAG_NOT_BEARER: 기수 아님, FLAG_NOT_OWNER: 원래 기수 아님, TERMS_REQUIRED: 현재 약관 미동의',
  })
  @ApiResponse({
    status: 404,
    description: 'NOT_FOUND: 깃발 없음 또는 현재·대상 축제 미발행',
  })
  @ApiResponse({
    status: 409,
    description:
      'FESTIVAL_MISMATCH: 현재 축제가 fromFestivalId와 다름, FLAG_HAS_CO_BEARERS: 공동 기수 있음, BEARER_LIMIT: 대상 축제에서 이미 기수, FLAG_NAME_TAKEN: 대상 축제에 같은 이름, BEARER_MODE_OFF: 기수 모드 꺼짐, IDEMPOTENCY_CONFLICT: 같은 멱등키로 다른 요청',
  })
  transferFestival(
    @Param('flagId') id: string,
    @CurrentUser() user: AuthUser,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
  ) {
    if (!key || key.length > 128)
      throw new BadRequestException({
        code: 'VALIDATION',
        message: 'Idempotency-Key가 필요합니다.',
      });
    return this.service.transferFestival(id, user.userId, key, body);
  }

  @RequireCurrentTerms()
  @Post(':flagId/festivals')
  @ApiBearerAuth()
  @ApiOperation({
    summary: '깃발에 페스티벌 추가',
    description:
      '원래 기수만. 전부 성공하거나 전부 실패합니다. 오류 본문의 festivalId가 원인 페스티벌입니다.',
  })
  @ApiHeader({
    name: 'Idempotency-Key',
    description: '요청별 고유 키, 최대 128자. 24시간 보관',
    required: true,
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['festivalIds'],
      properties: {
        festivalIds: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 10,
        },
      },
    },
  })
  addFestivals(
    @Param('flagId') id: string,
    @CurrentUser() user: AuthUser,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
  ) {
    if (!key || key.length > 128)
      throw new BadRequestException({
        code: 'VALIDATION',
        message: 'Idempotency-Key가 필요합니다.',
      });
    return this.service.addFestivals(id, user.userId, key, body);
  }

  @RequireCurrentTerms()
  @Delete(':flagId/festivals/:festivalId')
  @HttpCode(204)
  @ApiBearerAuth()
  @ApiOperation({
    summary: '깃발에서 페스티벌 제외',
    description:
      '원래 기수만. 마지막 하나는 409 LAST_FLAG_FESTIVAL, 숨겨진 페스티벌은 409 FLAG_HIDDEN.',
  })
  removeFestival(
    @Param('flagId') id: string,
    @Param('festivalId') festivalId: string,
    @CurrentUser() user: AuthUser,
  ) {
    return this.service.removeFestival(id, user.userId, festivalId);
  }

  @RequireCurrentTerms()
  @Post(':flagId/status')
  @HttpCode(200)
  @ApiBearerAuth()
  @ApiOperation({
    summary: '기수 현장 상태 변경',
    description:
      'clientAt은 필수 ISO 날짜 시간입니다. scheduled 상태에서 activity로 시작(위치 선택)하거나 status=ended로 종료합니다. active/resting 상태는 허용된 상태 전이만 받습니다. ended 상태의 재시작은 restart=true와 activity가 필요하며(위치 선택) KST 기준 하루 한 번입니다. 존 목록에 맞는 위치가 없으면 zoneId 대신 zoneLabel(직접 쓴 위치)을 보냅니다. 둘을 함께 보내면 400 VALIDATION이고, zoneLabel을 저장하면 zoneId는 null, zoneId를 저장하면 zoneLabel은 null입니다. 분당 12회로 제한됩니다.',
  })
  @ApiHeader({
    name: 'Idempotency-Key',
    description: '요청별 고유 키, 최대 128자. 24시간 보관',
    required: true,
    example: 'status-flg-123-001',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['clientAt'],
      properties: {
        clientAt: {
          type: 'string',
          format: 'date-time',
          description: '클라이언트 발생 시각. 서버보다 5분 넘게 미래면 거절',
        },
        zoneId: { type: 'string', description: '발행된 축제의 존 ID' },
        zoneLabel: {
          type: 'string',
          minLength: 1,
          maxLength: 20,
          description:
            '존 대신 직접 쓴 위치. 앞뒤 공백 제거 후 1..20자, 제어 문자 불가. zoneId와 함께 보낼 수 없음',
        },
        activity: { type: 'string', enum: ['slam', 'sing', 'train', 'calm'] },
        status: { type: 'string', enum: ['resting', 'ended'] },
        restart: {
          type: 'boolean',
          description: '종료 상태에서 재시작할 때 true',
        },
      },
      additionalProperties: false,
      example: {
        clientAt: '2026-10-21T09:00:00+09:00',
        zoneId: 'zone_a',
        activity: 'sing',
      },
    },
  })
  @ApiResponse({
    status: 200,
    description: '변경된 현장 상태',
    schema: {
      example: {
        flagId: 'flg_123',
        status: 'active',
        zoneId: 'zone_a',
        zoneLabel: null,
        activity: 'sing',
        updatedAt: '2026-10-21T00:00:00.000Z',
        updatedBy: { userId: 'usr_123', nickname: '민지' },
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: '멱등키, clientAt, 필드 조합 또는 값이 올바르지 않음',
  })
  @ApiResponse({ status: 401, description: '앱 access 토큰 없음 또는 만료' })
  @ApiResponse({ status: 403, description: '기수 권한 없음' })
  @ApiResponse({ status: 404, description: '깃발 또는 존을 찾을 수 없음' })
  @ApiResponse({
    status: 409,
    description:
      '오래된 clientAt, 허용되지 않은 상태 전이/재시작, 멱등키 충돌 또는 BEARER_MODE_OFF(소유자가 기수 모드를 끔)',
  })
  @ApiResponse({ status: 429, description: '분당 상태 업데이트 12회 초과' })
  status(
    @Param('flagId') id: string,
    @CurrentUser() user: AuthUser,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
  ) {
    if (!key || key.length > 128)
      throw new BadRequestException({
        code: 'VALIDATION',
        message: 'Idempotency-Key가 필요합니다.',
      });
    return this.service.status(id, user.userId, key, body);
  }

  @RequireCurrentTerms()
  @Post(':flagId/co-bearers/invite')
  @HttpCode(200)
  @ApiBearerAuth()
  @ApiOperation({
    summary: '공동 기수 초대 코드 발급',
    description:
      '원래 기수만 24시간 유효한 코드를 만들 수 있습니다. 공동 기수는 원래 기수를 빼고 최대 3명입니다(깃발당 기수 4명). 코드는 등록 API로 제출합니다.',
  })
  @ApiResponse({
    status: 200,
    description: '초대 코드와 만료 시각',
    schema: {
      example: { code: 'ABC234', expiresAt: '2026-10-22T00:00:00.000Z' },
    },
  })
  @ApiResponse({ status: 401, description: '앱 access 토큰 없음 또는 만료' })
  @ApiResponse({ status: 403, description: '원래 기수가 아님' })
  @ApiResponse({
    status: 409,
    description:
      '공동 기수 정원 초과, BEARER_MODE_OFF: 소유자가 기수 모드를 끔',
  })
  invite(@Param('flagId') id: string, @CurrentUser() user: AuthUser) {
    return this.service.invite(id, user.userId);
  }

  @Delete(':flagId/co-bearers/:userId')
  @HttpCode(204)
  @ApiBearerAuth()
  @ApiParam({
    name: 'userId',
    description: '제거할 공동 기수의 사용자 ID',
    example: 'usr_123',
  })
  @ApiOperation({
    summary: '공동 기수 해제',
    description:
      '원래 기수는 공동 기수를 해제할 수 있고, 공동 기수는 자신을 해제할 수 있습니다. 원래 기수는 제거할 수 없습니다.',
  })
  @ApiResponse({ status: 204, description: '해제 완료. 응답 본문 없음' })
  @ApiResponse({ status: 401, description: '앱 access 토큰 없음 또는 만료' })
  @ApiResponse({ status: 403, description: '해제 권한 없음' })
  @ApiResponse({
    status: 409,
    description:
      '원래 기수 제거 시도, BEARER_MODE_OFF: 소유자가 기수 모드를 끔',
  })
  removeBearer(
    @Param('flagId') id: string,
    @Param('userId') targetId: string,
    @CurrentUser() user: AuthUser,
  ) {
    return this.service.removeBearer(id, user.userId, targetId);
  }

  @Delete(':flagId')
  @HttpCode(200)
  @ApiBearerAuth()
  @ApiOperation({
    summary: '내 깃발 삭제',
    description:
      '원래 기수만 깃발을 지울 수 있습니다. 소유자가 탈퇴해 원래 기수가 비면 가장 먼저 등록한 기수가 지울 수 있습니다. 기수·팔로우·대표 지정·초대 코드·상태 기록·신고를 함께 지우고 공개 목록·라이브 보드·발행 팩에서 뺍니다.',
  })
  @ApiResponse({
    status: 200,
    description: '삭제 완료',
    schema: { example: { flagId: 'flg_abc123', deleted: true } },
  })
  @ApiResponse({ status: 401, description: '앱 access 토큰 없음 또는 만료' })
  @ApiResponse({
    status: 403,
    description:
      'FLAG_NOT_BEARER: 이 깃발의 기수가 아님, FLAG_NOT_OWNER: 공동 기수',
  })
  @ApiResponse({ status: 404, description: 'NOT_FOUND: 깃발 없음' })
  deleteFlag(@Param('flagId') id: string, @CurrentUser() user: AuthUser) {
    return this.service.deleteFlag(id, user.userId);
  }
}

@ApiTags('Flag Bearer')
@ApiBearerAuth()
@Controller('bearer')
export class BearerController {
  constructor(private readonly service: FlagsService) {}
  @RequireCurrentTerms()
  @Post('claim')
  @HttpCode(200)
  @ApiOperation({
    summary: '기수 코드 등록',
    description:
      '관리자 또는 원래 기수가 발급한 6자리 코드를 등록합니다. 축제당 사용자 한 명이 맡을 수 있는 깃발은 하나입니다. 코드 추측은 사용자, 기기, IP별로 제한됩니다.',
  })
  @ApiHeader({
    name: 'X-Device-Id',
    description:
      '코드 입력 제한에 사용하는 안정적인 기기 식별자. 전송을 권장합니다.',
    required: false,
    example: 'device-123',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['festivalId', 'code'],
      properties: {
        festivalId: {
          type: 'string',
          description: '발행된 축제 ID',
          example: 'fst_123',
        },
        code: {
          type: 'string',
          pattern: '^[A-HJ-NP-Z2-9]{6}$',
          minLength: 6,
          maxLength: 6,
          description: '6자리 등록 코드. 대소문자는 구분하지 않음',
          example: 'ABC234',
        },
      },
      example: { festivalId: 'fst_123', code: 'ABC234' },
    },
  })
  @ApiResponse({
    status: 200,
    description: '등록된 깃발 프로필과 공동 기수 ID 목록',
    schema: {
      example: {
        flagId: 'flg_123',
        flag: { id: 'flg_123', name: '푸른 깃발' },
        isNew: true,
        coBearers: ['usr_123'],
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: '축제 ID 또는 코드 형식이 올바르지 않음',
  })
  @ApiResponse({ status: 401, description: '앱 access 토큰 없음 또는 만료' })
  @ApiResponse({ status: 404, description: '발행되지 않은 축제' })
  @ApiResponse({
    status: 409,
    description: '축제당 깃발 보유 제한 또는 공동 기수 정원 초과',
  })
  @ApiResponse({
    status: 422,
    description:
      '유효하지 않거나 만료/사용된 코드. data.remainingAttempts에 남은 시도 횟수를 반환',
    schema: {
      example: {
        code: 'BEARER_CODE_INVALID',
        data: { remainingAttempts: 2 },
        message: '유효하지 않은 코드입니다.',
      },
    },
  })
  @ApiResponse({
    status: 423,
    description: '코드 입력 잠금. retryAfter 초를 반환',
  })
  claim(
    @CurrentUser() user: AuthUser,
    @Body() body: unknown,
    @Headers('x-device-id') deviceId: string | undefined,
    @Req() request: Request,
  ) {
    return this.service.claim(user.userId, body, {
      deviceId: deviceId ?? '',
      ip: request.ip || request.socket.remoteAddress || '',
    });
  }

  @RequireCurrentTerms()
  @Post('register')
  @ApiOperation({
    summary: '코드 없는 기수 등록',
    description:
      '등록 코드 없이 발행된 축제에 깃발 프로필을 만들고 요청자를 원래 기수로 등록합니다. 축제당 사용자 한 명이 맡을 수 있는 깃발은 하나입니다. 사진은 생성 뒤 POST /flags/{flagId}/photo로 올립니다. 같은 멱등키의 동일 요청은 저장된 응답을 재생합니다.',
  })
  @ApiHeader({
    name: 'Idempotency-Key',
    description: '요청별 고유 키, 최대 128자. 24시간 보관',
    required: true,
    example: 'register-fst-123-001',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['festivalId', 'name'],
      additionalProperties: false,
      properties: {
        festivalId: {
          type: 'string',
          description: '발행된 축제 ID',
          example: 'fst_123',
        },
        additionalFestivalIds: {
          type: 'array',
          maxItems: 9,
          uniqueItems: true,
          items: { type: 'string' },
          description:
            '같은 깃발로 함께 참여할 축제. 하나라도 안 되면 전부 실패',
        },
        name: {
          type: 'string',
          minLength: 2,
          maxLength: 20,
          description: '축제 안에서 고유한 깃발 이름',
        },
        bio: { type: 'string', nullable: true, maxLength: 60 },
        tags: {
          type: 'array',
          minItems: 1,
          maxItems: 3,
          uniqueItems: true,
          items: {
            type: 'string',
            enum: ['slam', 'sing', 'train', 'calm', 'newbie'],
          },
          description: '생략하면 ["newbie"]',
        },
        plan: {
          type: 'array',
          maxItems: 30,
          uniqueItems: true,
          items: { type: 'string' },
          description: '발행된 축제의 셋 ID',
        },
        planVisible: { type: 'boolean' },
        homeZoneId: {
          type: 'string',
          nullable: true,
          description: '발행된 축제의 존 ID',
        },
      },
      example: {
        festivalId: 'fst_123',
        name: '푸른 깃발',
        bio: '함께 노래해요',
        tags: ['sing'],
        homeZoneId: 'zone_a',
      },
    },
  })
  @ApiResponse({
    status: 201,
    description:
      '등록된 깃발 프로필과 기수 ID 목록. 기존 claim 응답과 같은 형식',
    schema: {
      example: {
        flagId: 'flg_123',
        flag: {
          id: 'flg_123',
          name: '푸른 깃발',
          thumbUrl: null,
          photoUrl: null,
          tags: ['sing'],
          bio: '함께 노래해요',
          followerCount: 0,
          planVisible: true,
          plan: [],
          homeZoneId: 'zone_a',
        },
        isNew: true,
        coBearers: ['usr_123'],
      },
    },
  })
  @ApiResponse({
    status: 400,
    description:
      '멱등키 누락, festivalId·name 누락, 미허용 필드, 길이/값 제약 위반 또는 팩에 없는 셋',
  })
  @ApiResponse({ status: 401, description: '앱 access 토큰 없음 또는 만료' })
  @ApiResponse({ status: 403, description: 'TERMS_REQUIRED: 현재 약관 미동의' })
  @ApiResponse({
    status: 404,
    description: 'NOT_FOUND: 발행되지 않은 축제, ZONE_NOT_FOUND: 팩에 없는 존',
  })
  @ApiResponse({
    status: 409,
    description:
      'BEARER_LIMIT: 이 축제에서 이미 기수, FLAG_NAME_TAKEN: 같은 이름의 깃발이 있음, IDEMPOTENCY_CONFLICT: 같은 멱등키로 다른 요청',
  })
  register(
    @CurrentUser() user: AuthUser,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
  ) {
    if (!key || key.length > 128)
      throw new BadRequestException({
        code: 'VALIDATION',
        message: 'Idempotency-Key가 필요합니다.',
      });
    return this.service.register(user.userId, key, body);
  }
}

@ApiTags('My Flags')
@ApiBearerAuth()
@Controller('me')
export class MyFlagsController {
  constructor(private readonly service: FlagsService) {}
  @Get('follows')
  @ApiOperation({
    summary: '내 팔로우 목록',
    description:
      '최근 팔로우순으로 조회합니다. festivalId를 보내면 해당 축제만 반환합니다.',
  })
  @ApiQuery({
    name: 'festivalId',
    required: false,
    description: '선택 축제 ID',
    example: 'fst_123',
  })
  @ApiResponse({
    status: 200,
    description: '팔로우한 깃발과 축제 ID, 팔로우 시각 목록',
    schema: {
      example: {
        items: [
          {
            flagId: 'flg_123',
            festivalId: 'fst_123',
            followedAt: '2026-10-21T00:00:00.000Z',
          },
        ],
      },
    },
  })
  @ApiResponse({ status: 401, description: '앱 access 토큰 없음 또는 만료' })
  follows(
    @CurrentUser() user: AuthUser,
    @Query('festivalId') festivalId?: string,
  ) {
    return this.service.myFollows(user.userId, festivalId);
  }
  @Get('pinned-flag')
  @ApiOperation({
    summary: '내 대표 깃발 조회',
    description:
      '대표 깃발은 계정당 하나이며 축제별로 나뉘지 않습니다. flag는 공개 깃발 상세와 같은 필드에 festivalId를 더합니다. 대표 깃발이 없거나, 팔로우가 끊겼거나, 공개 조회할 수 없으면(비공개·숨김·미발행 축제) 200으로 pinnedFlagId와 flag를 null로 줍니다. 소유자가 기수 모드를 끈 깃발은 기수가 아닌 조회자에게 status를 현장 정보 없는 예정 상태(status=scheduled, zoneId·activity null, updatedAt은 깃발 생성 시각)로 가립니다.',
  })
  @ApiResponse({
    status: 200,
    description: '대표 깃발 ID와 상세. 없으면 둘 다 null',
    schema: {
      example: {
        pinnedFlagId: 'flg_123',
        flag: {
          id: 'flg_123',
          name: '푸른 깃발',
          thumbUrl: '/api/v1/flags/flg_123/thumbnail',
          photoUrl: '/api/v1/flags/flg_123/photo',
          tags: ['sing'],
          bio: '함께 노래해요',
          followerCount: 3,
          planVisible: true,
          plan: [],
          homeZoneId: 'zone_a',
          festivalId: 'fst_123',
          status: {
            flagId: 'flg_123',
            status: 'scheduled',
            zoneId: null,
            zoneLabel: null,
            activity: null,
            updatedAt: '2026-10-21T00:00:00.000Z',
          },
          isFollowing: true,
          isBearer: false,
          isPinned: true,
          hidden: false,
        },
      },
    },
  })
  @ApiResponse({ status: 401, description: '앱 access 토큰 없음 또는 만료' })
  pinnedFlag(
    @CurrentUser() user: AuthUser,
    @Res({ passthrough: true }) response: Response,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    return this.service.pinnedFlag(user.userId);
  }
  @Get('bearer-flags')
  @ApiOperation({
    summary: '내 기수 깃발 목록',
    description:
      '내가 원래 기수 또는 공동 기수인 깃발을 최근 등록순으로 조회합니다. 발행된 축제의 깃발만 반환하며, 숨김 깃발도 hidden=true로 포함합니다. 소유자가 기수 모드를 끈 깃발은 ownerPaused=true입니다. festivalId를 보내면 해당 축제만 반환합니다(축제당 최대 1개).',
  })
  @ApiQuery({
    name: 'festivalId',
    required: false,
    description: '선택 축제 ID',
    example: 'fst_123',
  })
  @ApiResponse({
    status: 200,
    description: '기수 깃발 프로필(기수 시점 계획 포함)과 현장 상태 목록',
    schema: {
      example: {
        items: [
          {
            flagId: 'flg_123',
            festivalId: 'fst_123',
            isOwner: true,
            joinedAt: '2026-10-21T00:00:00.000Z',
            flag: {
              id: 'flg_123',
              name: '푸른 깃발',
              thumbUrl: null,
              photoUrl: null,
              tags: ['sing'],
              bio: null,
              followerCount: 0,
              planVisible: true,
              plan: [],
              homeZoneId: null,
            },
            status: {
              flagId: 'flg_123',
              status: 'scheduled',
              zoneId: null,
              zoneLabel: null,
              activity: null,
              updatedAt: '2026-10-21T00:00:00.000Z',
            },
            hidden: false,
            ownerPaused: false,
          },
        ],
      },
    },
  })
  @ApiResponse({ status: 401, description: '앱 access 토큰 없음 또는 만료' })
  bearerFlags(
    @CurrentUser() user: AuthUser,
    @Res({ passthrough: true }) response: Response,
    @Query('festivalId') festivalId?: string,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    return this.service.myBearerFlags(user.userId, festivalId);
  }
  @RequireCurrentTerms()
  @Put('pinned-flag')
  @ApiOperation({
    summary: '내 대표 깃발 지정',
    description:
      '팔로우 중인 깃발 ID를 지정합니다. null을 보내면 대표 깃발을 해제합니다.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['flagId'],
      properties: {
        flagId: {
          type: 'string',
          nullable: true,
          description: '팔로우 중인 깃발 ID 또는 null',
          example: 'flg_123',
        },
      },
      example: { flagId: 'flg_123' },
    },
  })
  @ApiResponse({
    status: 200,
    description: '현재 대표 깃발 ID',
    schema: { example: { pinnedFlagId: 'flg_123' } },
  })
  @ApiResponse({
    status: 400,
    description: 'flagId가 없거나 문자열/null이 아님',
  })
  @ApiResponse({ status: 401, description: '앱 access 토큰 없음 또는 만료' })
  @ApiResponse({ status: 409, description: '팔로우하지 않은 깃발' })
  pin(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    return this.service.pin(user.userId, body);
  }
  @RequireCurrentTerms()
  @Put('bearer-mode')
  @ApiOperation({
    summary: '내 기수 모드 켜기·끄기',
    description:
      '계정 단위 기수 모드를 저장합니다. 끄면 내가 원래 기수인 깃발이 깃발 목록·지도·라이브 보드·오프라인 팩·Live Activity·팔로워 알림에서 빠지고, 상세·사진·팔로우·대표 깃발 조회는 그대로입니다. 다시 켜면 바로 보입니다. 관리자 숨김은 풀리지 않습니다. 공동 기수로만 있는 깃발은 바꾸지 않습니다.',
  })
  @ApiResponse({
    status: 200,
    description: '저장된 기수 모드',
    schema: { example: { bearerMode: false } },
  })
  @ApiResponse({
    status: 400,
    description: 'enabled가 없거나 boolean이 아니거나 다른 필드가 있음',
  })
  @ApiResponse({ status: 401, description: '앱 access 토큰 없음 또는 만료' })
  bearerMode(@CurrentUser() user: AuthUser, @Body() body: BearerModeDto) {
    return this.service.setBearerMode(user.userId, body.enabled);
  }
}

@ApiTags('Admin Flags')
@ApiBearerAuth()
@Controller('admin')
export class AdminFlagsController {
  constructor(private readonly service: FlagsService) {}
  @Post('flags/:flagId/force-status')
  @HttpCode(200)
  @AdminRoles('editor', 'owner')
  @ApiParam({
    name: 'flagId',
    description: '깃발 ID',
    example: 'flg_1234567890',
  })
  @ApiOperation({
    summary: '관리자 깃발 상태 강제 변경',
    description:
      '기수 기기를 사용할 수 없을 때 editor/owner가 상태를 변경합니다. 이전·변경 상태와 관리자 ID를 감사 로그에 같은 트랜잭션으로 남깁니다.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['status', 'activity'],
      additionalProperties: false,
      properties: {
        status: {
          type: 'string',
          enum: ['scheduled', 'active', 'resting', 'ended'],
        },
        zoneId: {
          type: 'string',
          nullable: true,
          description:
            'active/resting이면 발행된 축제의 존 ID(zoneLabel을 보내면 생략), 나머지는 null',
        },
        zoneLabel: {
          type: 'string',
          nullable: true,
          minLength: 1,
          maxLength: 20,
          description:
            'active/resting에서 존 대신 직접 쓴 위치. zoneId와 함께 보낼 수 없음. 나머지는 생략 또는 null',
        },
        activity: {
          type: 'string',
          nullable: true,
          enum: ['slam', 'sing', 'train', 'calm', 'resting'],
          description: 'active이면 활동 값, resting이면 resting, 나머지는 null',
        },
      },
      example: { status: 'active', zoneId: 'zone_main', activity: 'sing' },
    },
  })
  @ApiResponse({
    status: 200,
    description: '서버 시각으로 갱신된 FlagStatus',
    schema: {
      example: {
        flagId: 'flg_1234567890',
        status: 'active',
        zoneId: 'zone_main',
        zoneLabel: null,
        activity: 'sing',
        updatedAt: '2026-10-21T00:00:00.000Z',
      },
    },
  })
  @ApiResponse({ status: 400, description: '잘못된 상태 조합' })
  @ApiResponse({ status: 401, description: '유효한 access JWT가 없습니다.' })
  @ApiResponse({ status: 403, description: 'editor/owner 권한 없음' })
  @ApiResponse({ status: 404, description: '깃발 또는 존을 찾을 수 없음' })
  forceStatus(
    @Param('flagId') id: string,
    @Req() request: AdminRequest,
    @Body() body: unknown,
  ) {
    if (!request.admin?.id)
      throw new UnauthorizedException('관리자 인증이 필요합니다.');
    return this.service.forceStatus(id, request.admin.id, body);
  }
  @Post('festivals/:festivalId/bearer-codes')
  @AdminRoles('editor', 'owner')
  @ApiParam({ name: 'festivalId', description: '축제 ID', example: 'fst_123' })
  @ApiOperation({
    summary: '기수 등록 코드 생성',
    description:
      'Bearer JWT와 editor/owner 역할이 필요합니다. 생성된 코드는 30일간 유효합니다.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['count'],
      properties: {
        count: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: '생성할 코드 수',
        },
        label: {
          type: 'string',
          maxLength: 100,
          description: '선택 관리용 메모',
        },
      },
      example: { count: 2, label: '현장 운영팀' },
    },
  })
  @ApiResponse({
    status: 201,
    description: '생성된 코드와 만료 시각',
    schema: {
      example: {
        codes: [{ code: 'ABC234', expiresAt: '2026-11-20T00:00:00.000Z' }],
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: 'count가 1~100 정수가 아니거나 label이 100자를 초과함',
  })
  @ApiResponse({ status: 401, description: '유효한 access JWT가 없습니다.' })
  @ApiResponse({ status: 403, description: 'editor/owner 권한 없음' })
  @ApiResponse({ status: 404, description: '축제를 찾을 수 없음' })
  createCodes(
    @Param('festivalId') id: string,
    @Body() body: unknown,
    @Req() request: AdminRequest,
    @Res({ passthrough: true }) response: Response,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    return this.service.createCodes(id, body, request.admin!.id);
  }
  @Get('festivals/:festivalId/bearer-codes')
  @AdminRoles('viewer', 'editor', 'owner')
  @ApiParam({ name: 'festivalId', description: '축제 ID', example: 'fst_123' })
  @ApiOperation({
    summary: '기수 등록 코드 목록',
    description:
      'Bearer JWT와 viewer 이상 역할이 필요합니다. 원문 코드와 사용 상태를 반환하므로 응답을 저장하지 마세요.',
  })
  @ApiResponse({
    status: 200,
    description:
      '원문 코드, 라벨, 사용 상태, 사용 사용자 및 연결 깃발. Cache-Control: no-store',
    schema: {
      example: {
        items: [
          {
            code: 'ABC234',
            label: '현장 운영팀',
            status: 'unused',
            usedBy: null,
            flagId: null,
          },
        ],
      },
    },
  })
  @ApiResponse({ status: 401, description: '유효한 access JWT가 없습니다.' })
  @ApiResponse({ status: 403, description: 'viewer 이상 권한 없음' })
  codes(
    @Param('festivalId') id: string,
    @Res({ passthrough: true }) response: Response,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    return this.service.listCodes(id);
  }
  @Get('festivals/:festivalId/flags')
  @AdminRoles('viewer', 'editor', 'owner')
  @ApiParam({ name: 'festivalId', description: '축제 ID', example: 'fst_123' })
  @ApiOperation({
    summary: '축제 깃발 관리 목록',
    description:
      'Bearer JWT와 viewer 이상 역할이 필요합니다. 해당 축제의 모든 깃발과 팔로워 수, 신고 수, 숨김 여부를 조회합니다. 계획은 공개 여부와 관계없이 전체를 돌려줍니다.',
  })
  @ApiResponse({
    status: 200,
    description:
      '깃발 프로필, 전체 계획과 계획 공개 여부, 공개 범위, 숨김 여부, 신고 수와 현장 상태 목록',
  })
  @ApiResponse({ status: 401, description: '유효한 access JWT가 없습니다.' })
  @ApiResponse({ status: 403, description: 'viewer 이상 권한 없음' })
  flags(@Param('festivalId') id: string) {
    return this.service.adminFlags(id);
  }
  @Post('festivals/:festivalId/flags')
  @AdminRoles('editor', 'owner')
  @ApiParam({ name: 'festivalId', description: '축제 ID', example: 'fst_123' })
  @ApiOperation({
    summary: '관리자 깃발 생성',
    description:
      'Bearer JWT와 editor/owner 역할이 필요합니다. 기수 없는 공개 깃발을 예정 상태로 만들고, 감사 기록과 축제 팩 갱신을 같은 트랜잭션에서 처리합니다.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['name', 'tags'],
      additionalProperties: false,
      properties: {
        name: { type: 'string', minLength: 2, maxLength: 20 },
        bio: { type: 'string', nullable: true, maxLength: 60 },
        tags: {
          type: 'array',
          minItems: 1,
          maxItems: 3,
          uniqueItems: true,
          items: {
            type: 'string',
            enum: ['slam', 'sing', 'train', 'calm', 'newbie'],
          },
        },
        photoUrl: {
          type: 'string',
          nullable: true,
          maxLength: 500,
          description: 'https 사진 URL. 썸네일도 같은 URL을 쓴다.',
        },
        homeZoneId: {
          type: 'string',
          nullable: true,
          description: '축제 팩(발행본 우선)의 존 ID',
        },
        plan: {
          type: 'array',
          maxItems: 30,
          uniqueItems: true,
          items: { type: 'string' },
          description: '축제 팩(발행본 우선)의 셋 ID',
        },
        planVisible: { type: 'boolean' },
      },
      example: {
        name: '호락호락',
        bio: '처음 와도 괜찮아요.',
        tags: ['slam', 'sing', 'newbie'],
        photoUrl: 'https://example.com/flag.jpg',
        homeZoneId: 'zone_main',
        plan: ['set_1', 'set_2'],
        planVisible: true,
      },
    },
  })
  @ApiResponse({
    status: 201,
    description: '생성된 관리자용 깃발(전체 계획 포함)',
    schema: {
      example: {
        id: 'flg_1234567890',
        name: '호락호락',
        thumbUrl: 'https://example.com/flag.jpg',
        photoUrl: 'https://example.com/flag.jpg',
        tags: ['slam', 'sing', 'newbie'],
        bio: '처음 와도 괜찮아요.',
        followerCount: 0,
        planVisible: true,
        plan: ['set_1', 'set_2'],
        homeZoneId: 'zone_main',
        visibility: 'public',
        hidden: false,
        reportCount: 0,
        status: {
          flagId: 'flg_1234567890',
          status: 'scheduled',
          zoneId: null,
          zoneLabel: null,
          activity: null,
          updatedAt: '2026-11-08T00:00:00.000Z',
        },
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: '필수 필드 누락, 형식 오류, 팩에 없는 셋',
  })
  @ApiResponse({ status: 401, description: '유효한 access JWT가 없습니다.' })
  @ApiResponse({ status: 403, description: 'editor/owner 권한 없음' })
  @ApiResponse({ status: 404, description: '축제 또는 존을 찾을 수 없음' })
  @ApiResponse({
    status: 409,
    description: 'FLAG_NAME_TAKEN: 같은 축제에 같은 이름의 깃발이 있음',
  })
  createFlag(
    @Param('festivalId') id: string,
    @Body() body: unknown,
    @Req() request: AdminRequest,
  ) {
    return this.service.adminCreate(id, body, request.admin!.id);
  }
  @Patch('flags/:flagId')
  @AdminRoles('editor', 'owner')
  @ApiParam({
    name: 'flagId',
    description: '수정할 깃발 ID',
    example: 'flg_1234567890',
  })
  @ApiOperation({
    summary: '관리자 깃발 편집',
    description:
      'Bearer JWT와 editor/owner 역할이 필요합니다. 보낸 필드만 바꾸며, 바뀐 필드의 이전·이후 값을 감사 기록에 남기고 축제 팩을 갱신합니다. 현장 상태는 force-status로 바꿉니다.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      minProperties: 1,
      additionalProperties: false,
      properties: {
        name: { type: 'string', minLength: 2, maxLength: 20 },
        bio: { type: 'string', nullable: true, maxLength: 60 },
        tags: {
          type: 'array',
          minItems: 1,
          maxItems: 3,
          uniqueItems: true,
          items: {
            type: 'string',
            enum: ['slam', 'sing', 'train', 'calm', 'newbie'],
          },
        },
        photoUrl: {
          type: 'string',
          nullable: true,
          maxLength: 500,
          description: 'https 사진 URL. 썸네일도 같은 URL을 쓴다.',
        },
        homeZoneId: {
          type: 'string',
          nullable: true,
          description: '축제 팩(발행본 우선)의 존 ID',
        },
        plan: {
          type: 'array',
          maxItems: 30,
          uniqueItems: true,
          items: { type: 'string' },
          description: '축제 팩(발행본 우선)의 셋 ID',
        },
        planVisible: { type: 'boolean' },
      },
      example: { plan: ['set_1', 'set_2'], planVisible: false },
    },
  })
  @ApiResponse({
    status: 200,
    description: '수정된 관리자용 깃발(전체 계획 포함)',
  })
  @ApiResponse({
    status: 400,
    description: '수정할 필드 없음, 형식 오류, 팩에 없는 셋',
  })
  @ApiResponse({ status: 401, description: '유효한 access JWT가 없습니다.' })
  @ApiResponse({ status: 403, description: 'editor/owner 권한 없음' })
  @ApiResponse({ status: 404, description: '깃발 또는 존을 찾을 수 없음' })
  @ApiResponse({
    status: 409,
    description: 'FLAG_NAME_TAKEN: 같은 축제에 같은 이름의 깃발이 있음',
  })
  updateFlag(
    @Param('flagId') id: string,
    @Body() body: unknown,
    @Req() request: AdminRequest,
  ) {
    return this.service.adminUpdate(id, body, request.admin!.id);
  }
  @Get('festivals/:festivalId/bearers')
  @AdminRoles('viewer', 'editor', 'owner')
  @ApiParam({ name: 'festivalId', description: '축제 ID', example: 'fst_123' })
  @ApiOperation({
    summary: '축제 기수 및 깃발 상태 목록',
    description:
      'Bearer JWT와 viewer 이상 역할이 필요합니다. 해당 축제 기수의 별명, 소유자 여부, 연결 깃발과 현재 현장 상태(공유한 존·활동·갱신 시각)를 조회합니다. 응답은 Cache-Control: no-store입니다.',
  })
  @ApiResponse({
    status: 200,
    description: '축제 기수 목록',
    schema: {
      example: {
        items: [
          {
            userId: '550e8400-e29b-41d4-a716-446655440000',
            nickname: '기수',
            flagId: 'flg_123',
            flagName: '파란 깃발',
            isOwner: true,
            joinedAt: '2026-10-21T00:00:00.000Z',
            hidden: false,
            status: 'active',
            zoneId: 'zon_front',
            zoneLabel: null,
            activity: 'slam',
            statusUpdatedAt: '2026-10-21T12:00:00.000Z',
          },
        ],
      },
    },
  })
  @ApiResponse({ status: 401, description: '유효한 access JWT가 없습니다.' })
  @ApiResponse({ status: 403, description: 'viewer 이상 권한 없음' })
  @ApiResponse({ status: 404, description: '축제를 찾을 수 없음' })
  bearers(
    @Param('festivalId') id: string,
    @Res({ passthrough: true }) response: Response,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    return this.service.adminBearers(id);
  }
  @Get('flags/reported')
  @AdminRoles('viewer', 'editor', 'owner')
  @ApiOperation({
    summary: '신고된 깃발 조회',
    description:
      'Bearer JWT와 viewer 이상 역할이 필요합니다. 기본적으로 신고가 3건 이상인 깃발을 조회합니다.',
  })
  @ApiQuery({
    name: 'festivalId',
    required: false,
    description: '선택 축제 ID',
    example: 'fst_123',
  })
  @ApiQuery({
    name: 'minReports',
    required: false,
    description: '최소 신고 수, 1 이상의 정수. 기본값 3',
    type: Number,
    example: 3,
  })
  @ApiResponse({
    status: 200,
    description: '신고된 깃발, 숨김 여부, 신고 사유/메모 목록',
  })
  @ApiResponse({
    status: 400,
    description: 'minReports가 1 이상의 정수가 아님',
  })
  @ApiResponse({ status: 401, description: '유효한 access JWT가 없습니다.' })
  @ApiResponse({ status: 403, description: 'viewer 이상 권한 없음' })
  reported(
    @Query('festivalId') festivalId?: string,
    @Query('minReports') min?: string,
  ) {
    return this.service.reported(
      festivalId,
      min === undefined ? 3 : Number(min),
    );
  }
  @Get('flags/blocked')
  @AdminRoles('viewer', 'editor', 'owner')
  @ApiOperation({
    summary: '사용자 차단 내역 조회',
    description:
      'Bearer JWT와 viewer 이상 역할이 필요합니다. 기수가 차단당한 깃발별로 차단한 서로 다른 사용자 수와 최근 차단 시각을 최근순으로 반환합니다. 차단한 사용자 정보는 포함하지 않습니다.',
  })
  @ApiQuery({
    name: 'minBlocks',
    required: false,
    description: '최소 차단 수, 1 이상의 정수. 기본값 1',
    type: Number,
    example: 1,
  })
  @ApiResponse({
    status: 200,
    description: '차단된 깃발, 차단 수, 최근 차단 시각 목록',
    schema: {
      example: {
        items: [
          {
            flag: {
              id: 'flg_123',
              name: '파란 깃발',
              festivalId: 'fst_123',
              hidden: false,
            },
            blockCount: 2,
            latestAt: '2026-11-30T12:00:00.000Z',
          },
        ],
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: 'minBlocks가 1 이상의 정수가 아님',
  })
  @ApiResponse({ status: 401, description: '유효한 access JWT가 없습니다.' })
  @ApiResponse({ status: 403, description: 'viewer 이상 권한 없음' })
  blocked(@Query('minBlocks') min?: string) {
    return this.service.blocked(min === undefined ? 1 : Number(min));
  }
  @Post('flags/:flagId/hide')
  @AdminRoles('editor', 'owner')
  @ApiParam({ name: 'flagId', description: '숨길 깃발 ID', example: 'flg_123' })
  @ApiOperation({
    summary: '깃발 공개 숨김',
    description:
      'Bearer JWT와 editor/owner 역할이 필요합니다. 숨긴 깃발은 공개 상세와 사진에서 조회되지 않습니다.',
  })
  @ApiResponse({
    status: 201,
    description: '숨김 적용 결과',
    schema: { example: { flagId: 'flg_123', hidden: true } },
  })
  @ApiResponse({ status: 401, description: '유효한 access JWT가 없습니다.' })
  @ApiResponse({ status: 403, description: 'editor/owner 권한 없음' })
  @ApiResponse({ status: 404, description: '깃발을 찾을 수 없음' })
  hide(@Param('flagId') id: string, @Req() request: AdminRequest) {
    return this.service.setHidden(id, true, request.admin!.id);
  }
  @Post('flags/:flagId/unhide')
  @AdminRoles('editor', 'owner')
  @ApiParam({
    name: 'flagId',
    description: '숨김 해제할 깃발 ID',
    example: 'flg_123',
  })
  @ApiOperation({
    summary: '깃발 공개 숨김 해제',
    description: 'Bearer JWT와 editor/owner 역할이 필요합니다.',
  })
  @ApiResponse({
    status: 201,
    description: '숨김 해제 결과',
    schema: { example: { flagId: 'flg_123', hidden: false } },
  })
  @ApiResponse({ status: 401, description: '유효한 access JWT가 없습니다.' })
  @ApiResponse({ status: 403, description: 'editor/owner 권한 없음' })
  @ApiResponse({ status: 404, description: '깃발을 찾을 수 없음' })
  unhide(@Param('flagId') id: string, @Req() request: AdminRequest) {
    return this.service.setHidden(id, false, request.admin!.id);
  }
}
