import {
  BadRequestException,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpException,
  NotFoundException,
  Param,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import {
  ApiHeader,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { brotliCompressSync, gzipSync } from 'zlib';
import type { Request, Response } from 'express';
import { canonicalFestivalId } from '../../../scripts/festival-aliases.cjs';
import { apiSuccess } from '../../common/interfaces/api-response.interface';
import { Public } from '../auth/decorator/public.decorator';
import { DeviceAuthGuard } from '../device/device-auth.guard';
import { DeviceService } from '../device/device.service';
import {
  envelopeEtag,
  packChangesEtag,
  PublicFestivalService,
} from './public-festival.service';
import { PublicLiveService } from './public-live.service';
import { withPublicPlaceholders } from './artist-placeholder';
import { withRequestedFestivalId } from './festival-alias-response';
import { publicOrigin, withAbsoluteImageUrls } from './absolute-image-urls';

function matchesEtag(header: string | undefined, etag: string): boolean {
  return (
    header
      ?.split(',')
      .map((value) => value.trim())
      .some(
        (value) =>
          value === '*' ||
          value.replace(/^W\//, '') === etag.replace(/^W\//, ''),
      ) ?? false
  );
}

function acceptsEncoding(
  header: string | undefined,
  encoding: string,
): boolean {
  return (
    header?.split(',').some((part) => {
      const [name, ...parameters] = part.trim().split(';');
      if (name.toLowerCase() !== encoding) return false;
      const quality = parameters
        .map((parameter) => parameter.trim().match(/^q\s*=\s*([0-9.]+)$/i))
        .find(Boolean)?.[1];
      return (
        quality === undefined || (Number(quality) > 0 && Number(quality) <= 1)
      );
    }) ?? false
  );
}

const festivalId = {
  name: 'id',
  description: '발행된 축제 ID',
  example: 'fst_01234567',
};

function jsonErrorSchema(code: string) {
  return {
    type: 'object' as const,
    required: ['code', 'data', 'message'],
    properties: {
      code: { type: 'string' as const, example: code },
      data: { nullable: true, example: null },
      message: {
        type: 'string' as const,
        example: '요청을 처리할 수 없습니다.',
      },
    },
  };
}

@ApiTags('Public Festivals')
@Public()
@Controller('festivals')
export class PublicFestivalController {
  constructor(
    private readonly service: PublicFestivalService,
    private readonly liveService: PublicLiveService,
    private readonly deviceAuth: DeviceAuthGuard,
    private readonly devices: DeviceService,
  ) {}

  private send(
    response: Response,
    body: unknown,
    etag?: string,
    ifNoneMatch?: string,
  ) {
    response.setHeader('Date', new Date().toUTCString());
    if (etag) response.setHeader('ETag', etag);
    if (etag && matchesEtag(ifNoneMatch, etag)) {
      response.status(304).end();
      return;
    }
    response.json(apiSuccess(body));
  }

  @Get()
  @ApiOperation({
    summary: '축제 목록',
    description:
      '발행 축제와 판매처에서 발견한 축제를 함께 조회합니다. artists는 검색용 출연진 이름과 확인된 전체 공연 일정이며 사진 정보는 포함하지 않습니다. artistNames는 같은 출연진 이름 중 최대 50개입니다. 각 항목의 ticketLinks(최대 5개)는 예매처·공식 링크이며 thumbUrl은 썸네일입니다. 발견 항목은 status=discovered, packVersion=0이며 팩은 아직 없습니다. 발견 항목의 날짜는 공연 날짜만 뜻하고 시작 시각은 확인되지 않았습니다. 요청 본문은 없습니다.',
  })
  @ApiQuery({
    name: 'after',
    required: false,
    description:
      '조회 하한 날짜 YYYY-MM-DD 또는 이전 응답의 nextCursor(조회 하한 날짜~v2~정렬 기준일~순위~날짜~축제 ID, URL 인코딩 필요). 진행 중, 다가오는 일정, 종료된 일정 순으로 정렬하며 같은 날짜는 ID 순입니다. 유효한 이전 형식 커서는 날짜 하한을 유지한 첫 페이지로 전환하고 새 커서를 반환합니다.',
    example: '2026-10-21',
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    description: '페이지 크기 1~50, 기본 20',
    example: 20,
  })
  @ApiHeader({
    name: 'If-None-Match',
    required: false,
    description: '이전 목록 응답의 ETag. 일치하면 304.',
  })
  @ApiHeader({
    name: 'X-Device-Id',
    required: false,
    description: '기기 Bearer와 함께 전송하면 각 축제의 pinned를 포함합니다.',
  })
  @ApiResponse({
    status: 200,
    description: '발행 축제 및 발견 항목 요약과 다음 페이지 커서',
    schema: {
      type: 'object',
      example: {
        code: 'SUCCESS',
        data: {
          items: [
            {
              id: 'fst_01234567',
              name: '가을 음악 축제',
              firstDate: '2026-10-24',
              lastDate: '2026-10-24',
              packVersion: 1,
              artists: [
                {
                  name: '샘플 밴드',
                  performances: [
                    {
                      startsAt: '2026-10-24T19:00:00+09:00',
                      date: '2026-10-24',
                      stageName: '메인 무대',
                    },
                  ],
                },
              ],
              thumbUrl: 'https://example.com/festival.webp',
              ticketLinks: [
                { label: '예스24', url: 'https://ticket.yes24.com/Perf/12345' },
              ],
              artistNames: ['노이즈캔디', '삼보마스터'],
              status: 'upcoming',
            },
            {
              id: 'fst_1234567890abcdef',
              name: '겨울 페스티벌',
              venue: '공연장',
              firstDate: '2026-12-25',
              lastDate: '2026-12-26',
              packVersion: 0,
              flagsEnabled: false,
              thumbUrl: null,
              ticketLinks: [
                {
                  label: '멜론티켓',
                  url: 'https://ticket.melon.com/performance/index.htm?prodId=12345',
                },
              ],
              artistNames: [],
              status: 'discovered',
              sourceUrl:
                'https://ticket.melon.com/performance/index.htm?prodId=12345',
              officialInstagramUrl:
                'https://www.instagram.com/grandmintfestival/',
            },
          ],
          nextCursor: null,
        },
        message: '성공적으로 처리되었습니다.',
      },
    },
  })
  @ApiResponse({ status: 304, description: '목록이 변경되지 않았습니다.' })
  @ApiResponse({
    status: 400,
    description: 'after 또는 limit 형식 오류',
    schema: jsonErrorSchema('VALIDATION'),
  })
  async list(
    @Query('after') after: string | undefined,
    @Query('limit') limit: string | undefined,
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Req() request: Request,
    @Res() response: Response,
  ) {
    const body = await this.service.list(after, limit);
    const deviceId = request.header('x-device-id');
    const principal = deviceId
      ? await this.deviceAuth.resolveOptionalPrincipal(request)
      : undefined;
    response.setHeader('Vary', 'Origin, Authorization, X-Device-Id');
    if (deviceId && principal) {
      try {
        const { items } = await this.devices.listSubscriptions(
          deviceId,
          principal,
        );
        const pins = new Map<string, boolean>();
        for (const item of items) {
          const canonical = canonicalFestivalId(item.festivalId);
          pins.set(canonical, (pins.get(canonical) ?? false) || item.pinned);
        }
        body.items = body.items.map((item) => ({
          ...item,
          pinned: pins.get(item.id) ?? false,
        }));
        response.setHeader('Cache-Control', 'private, max-age=60');
      } catch (error) {
        if (
          !(error instanceof BadRequestException) &&
          !(error instanceof ForbiddenException) &&
          !(error instanceof NotFoundException)
        )
          throw error;
      }
    }
    if (!response.hasHeader('Cache-Control'))
      response.setHeader('Cache-Control', 'public, no-cache, must-revalidate');
    const published = withAbsoluteImageUrls(body, publicOrigin(request));
    this.send(
      response,
      published,
      envelopeEtag(this.service.etag(published)),
      ifNoneMatch,
    );
  }

  @Get(':id')
  @ApiOperation({
    summary: '축제 상세 정보',
    description:
      '목록의 축제 ID로 상세를 조회합니다. 발견된 축제는 검증된 공식 시간표가 있으면 날짜·무대·아티스트·시작 시각·종료 시각(미공개 시 null)·출처 URL·원본 이미지 URL을 timetable에 반환합니다. 검증된 공연별 시각이 없으면 빈 배열입니다. 공식 장소 좌표가 검증된 발견 축제는 location에 위도·경도·장소명·출처를 반환합니다. 발행 축제의 좌표는 directions.location에 있습니다. 요청 본문은 없습니다.',
  })
  @ApiParam({
    name: 'id',
    description: '축제 목록에서 받은 ID',
    example: 'fst_0123456789abcdef',
  })
  @ApiResponse({
    status: 200,
    description:
      '축제 상세와 발행된 타임테이블 또는 발견 출연진. 발견 축제의 검증된 장소 좌표는 location, 발행 팩의 좌표는 directions.location입니다. 공식 날짜별 출연진이 확인된 발견 축제에는 artists[].dates(YYYY-MM-DD 배열)가 포함될 수 있습니다. 개별 공연 시각이 검증되지 않았다면 timetable은 빈 배열입니다. 공식 출연진 계정이 검증된 발견 축제에는 artists[].profileUrl이 포함될 수 있습니다. imageUrl은 서버에 저장된 사진에만 부여하며, Creative Commons 사진에는 imageCredit(저작자·라이선스·원본·변경 사항)을 함께 반환합니다.',
    schema: {
      type: 'object',
      example: {
        code: 'SUCCESS',
        data: {
          id: 'fst_0123456789abcdef',
          name: '샘플 페스티벌',
          venue: 'KINTEX HALL 7/8/9/10',
          timezone: 'Asia/Seoul',
          packVersion: 1,
          thumbUrl:
            '/api/v1/festivals/images/00000000-0000-4000-8000-000000000001.webp',
          ticketLinks: [],
          directions: {
            location: {
              latitude: 37.66469544695199,
              longitude: 126.742064181796,
              label: 'KINTEX HALL 7/8/9/10',
              source: {
                name: '멜론티켓',
                url: 'https://ticket.melon.com/performance/index.htm?prodId=213793',
                verifiedAt: '2026-10-28T11:00:00Z',
              },
            },
          },
          days: [
            {
              date: '2026-11-20',
              startsAt: '2026-11-20T12:00:00+09:00',
              endsAt: '2026-11-20T22:00:00+09:00',
            },
          ],
          stages: [{ id: 'stg_main', name: '메인 무대', order: 1 }],
          artists: [
            {
              name: '샘플 밴드',
              imageUrl:
                '/api/v1/festivals/images/00000000-0000-4000-8000-000000000002.webp',
            },
          ],
          timetable: [
            {
              id: 'set_example',
              date: '2026-11-20',
              stageId: 'stg_main',
              stageName: '메인 무대',
              artist: '샘플 밴드',
              startsAt: '2026-11-20T13:00:00+09:00',
              endsAt: '2026-11-20T14:00:00+09:00',
              imageUrl:
                '/api/v1/festivals/images/00000000-0000-4000-8000-000000000002.webp',
            },
          ],
        },
        message: '성공적으로 처리되었습니다.',
      },
    },
  })
  @ApiResponse({
    status: 404,
    description: '축제를 찾을 수 없습니다.',
    schema: jsonErrorSchema('FESTIVAL_NOT_FOUND'),
  })
  async detail(
    @Param('id') id: string,
    @Req() request: Request,
    @Res() response: Response,
  ) {
    const body = withAbsoluteImageUrls(
      withRequestedFestivalId(
        withPublicPlaceholders(await this.service.detail(id)),
        id,
      ),
      publicOrigin(request),
    );
    response.setHeader('Cache-Control', 'public, max-age=60');
    this.send(response, body);
  }

  @Get(':id/pack/version')
  @ApiOperation({
    summary: '발행 팩 버전 확인',
    description:
      '앱의 저장 팩과 비교할 버전·갱신 시각·ETag를 조회합니다. 요청 본문은 없습니다.',
  })
  @ApiParam(festivalId)
  @ApiHeader({
    name: 'If-None-Match',
    required: false,
    description: '이전 버전 ETag. 일치하면 304.',
  })
  @ApiResponse({
    status: 200,
    description: '발행 팩 버전',
    schema: {
      type: 'object',
      example: {
        code: 'SUCCESS',
        data: {
          packVersion: 1,
          packUpdatedAt: '2026-10-20T09:00:00Z',
          etag: '"cdm9-v1"',
          mapVersion: 'zm-3f2a9c1d0b7e',
        },
        message: '성공적으로 처리되었습니다.',
      },
    },
  })
  @ApiResponse({
    status: 404,
    description: '발행된 축제가 없습니다.',
    schema: jsonErrorSchema('FESTIVAL_NOT_FOUND'),
  })
  @ApiResponse({ status: 304, description: '팩 버전이 변경되지 않았습니다.' })
  async version(
    @Param('id') id: string,
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res() response: Response,
  ) {
    const body = await this.service.version(id);
    response.setHeader('Cache-Control', 'public, no-cache, must-revalidate');
    this.send(response, body, body.etag, ifNoneMatch);
  }

  @Get(':id/pack/changes')
  @ApiOperation({
    summary: '받은 팩과 현재 발행 팩의 차이',
    description:
      'from에 앱이 가진 팩 버전을 보내면 현재 발행 버전, 받을 팩 크기(sizeBytes), 바뀐 공연 수(changedSets), 막차·마지막 셔틀 시각 변경(ISO8601), 날짜별 막차 변경(lastDepartures)을 돌려줍니다. 이전 버전 기록이 없으면 changedSets는 null입니다. ETag가 같으면 304입니다. 요청 본문은 없습니다.',
  })
  @ApiParam(festivalId)
  @ApiQuery({
    name: 'from',
    required: true,
    description: '앱에 저장된 팩 버전(1 이상 정수)',
    example: 12,
  })
  @ApiResponse({
    status: 200,
    description: '팩 변경 요약',
    schema: {
      type: 'object',
      example: {
        code: 'SUCCESS',
        data: {
          fromVersion: 12,
          toVersion: 13,
          sizeBytes: 524288,
          changedSets: 2,
          lastShuttleAt: {
            before: '2026-10-17T23:40:00+09:00',
            after: '2026-10-17T23:20:00+09:00',
          },
          lastTrainAt: null,
          lastDepartures: [
            {
              date: '2026-10-18',
              before: { shuttleAt: '2026-10-18T23:40:00+09:00', trainAt: null },
              after: {
                shuttleAt: '2026-10-18T23:20:00+09:00',
                trainAt: '2026-10-19T00:12:00+09:00',
              },
            },
          ],
        },
        message: '성공적으로 처리되었습니다.',
      },
    },
  })
  @ApiHeader({
    name: 'If-None-Match',
    required: false,
    description:
      '이전 응답의 ETag. from과 현재 공개 팩(버전·이미지 승인 상태)이 같으면 304.',
  })
  @ApiResponse({ status: 304, description: '변경 요약이 바뀌지 않았습니다.' })
  @ApiResponse({
    status: 400,
    description: 'from이 1 이상 정수가 아닙니다.',
    schema: jsonErrorSchema('VALIDATION'),
  })
  @ApiResponse({
    status: 404,
    description: '발행된 축제가 없습니다.',
    schema: jsonErrorSchema('FESTIVAL_NOT_FOUND'),
  })
  async packChanges(
    @Param('id') id: string,
    @Query('from') from: string | undefined,
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res() response: Response,
  ) {
    const fromVersion = Number(from);
    if (
      !from ||
      !/^\d+$/.test(from) ||
      !Number.isSafeInteger(fromVersion) ||
      fromVersion < 1
    )
      throw new BadRequestException({
        code: 'VALIDATION',
        message: 'from은 1 이상 정수여야 합니다.',
      });
    const { changes, packEtag } = await this.service.packChanges(
      id,
      fromVersion,
    );
    response.setHeader('Cache-Control', 'public, no-cache, must-revalidate');
    this.send(
      response,
      changes,
      packChangesEtag(fromVersion, packEtag),
      ifNoneMatch,
    );
  }

  @Get(':id/pack')
  @ApiOperation({
    summary: '발행 축제 팩',
    description:
      '발행된 축제 전체 JSON 팩을 받습니다. Brotli 또는 gzip 압축을 지원합니다. 요청 본문은 없습니다.',
  })
  @ApiParam(festivalId)
  @ApiHeader({
    name: 'If-None-Match',
    required: false,
    description: '이전 팩 ETag. 일치하면 304.',
  })
  @ApiHeader({
    name: 'Accept-Encoding',
    required: false,
    description: 'br, gzip 또는 identity. q=0인 압축은 사용하지 않습니다.',
  })
  @ApiResponse({
    status: 200,
    description: '발행 팩 JSON',
    schema: {
      type: 'object',
      additionalProperties: true,
      example: {
        code: 'SUCCESS',
        data: {
          id: 'fst_01234567',
          name: '가을 음악 축제',
          days: [{ date: '2026-10-24' }],
          packVersion: 1,
          artists: [{ name: '샘플 밴드', imageUrl: null }],
        },
        message: '성공적으로 처리되었습니다.',
      },
    },
  })
  @ApiResponse({ status: 304, description: '팩 버전이 변경되지 않았습니다.' })
  @ApiResponse({
    status: 404,
    description: '발행된 축제가 없습니다.',
    schema: jsonErrorSchema('FESTIVAL_NOT_FOUND'),
  })
  async pack(
    @Param('id') id: string,
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Headers('accept-encoding') acceptEncoding: string | undefined,
    @Req() request: Request,
    @Res() response: Response,
  ) {
    const { document: body, etag } = await this.service.publishedPack(id);
    response.setHeader('Cache-Control', 'public, no-cache, must-revalidate');
    response.setHeader('Date', new Date().toUTCString());
    response.setHeader('Vary', 'Accept-Encoding');
    response.setHeader('ETag', etag);
    if (matchesEtag(ifNoneMatch, etag)) {
      response.status(304).end();
      return;
    }
    const raw = Buffer.from(
      JSON.stringify(
        apiSuccess(
          withAbsoluteImageUrls(
            withRequestedFestivalId(withPublicPlaceholders(body), id),
            publicOrigin(request),
          ),
        ),
      ),
    );
    response.type('application/json');
    if (acceptsEncoding(acceptEncoding, 'br')) {
      response.setHeader('Content-Encoding', 'br');
      response.send(brotliCompressSync(raw));
    } else if (acceptsEncoding(acceptEncoding, 'gzip')) {
      response.setHeader('Content-Encoding', 'gzip');
      response.send(gzipSync(raw));
    } else {
      response.send(raw);
    }
  }

  @Get(':id/flags')
  @ApiOperation({
    summary: '축제 공개 깃발 목록',
    description:
      '공개·비숨김 깃발만 반환합니다. tag를 여러 번 보내면 OR 필터입니다. 요청 본문은 없습니다.',
  })
  @ApiParam(festivalId)
  @ApiQuery({
    name: 'tag',
    required: false,
    isArray: true,
    enum: ['slam', 'sing', 'train', 'calm', 'newbie'],
    description: '반복 가능. 예: ?tag=slam&tag=calm',
  })
  @ApiResponse({
    status: 200,
    description: '공개 깃발 프로필과 팩 버전',
    schema: {
      type: 'object',
      example: {
        code: 'SUCCESS',
        data: {
          items: [{ id: 'flg_01234567', name: '응원 깃발', tags: ['slam'] }],
          packVersion: 1,
        },
        message: '성공적으로 처리되었습니다.',
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: 'tag 값 오류',
    schema: jsonErrorSchema('VALIDATION'),
  })
  @ApiResponse({
    status: 404,
    description: '발행된 축제가 없습니다.',
    schema: jsonErrorSchema('FESTIVAL_NOT_FOUND'),
  })
  async flags(
    @Param('id') id: string,
    @Query('tag') tag: string | string[] | undefined,
    @Res() response: Response,
  ) {
    if (tag !== undefined && typeof tag !== 'string' && !Array.isArray(tag))
      throw new BadRequestException({
        code: 'VALIDATION',
        message: 'tag 형식이 올바르지 않습니다.',
      });
    const body = await this.service.flags(
      id,
      tag === undefined ? undefined : Array.isArray(tag) ? tag : [tag],
    );
    response.setHeader('Cache-Control', 'public, no-cache, must-revalidate');
    this.send(response, body);
  }

  @Get(':id/instagram')
  @ApiOperation({
    summary: '축제 공식 인스타그램 최근 게시물',
    description:
      '서버가 5분마다 Meta Business Discovery로 받아 둔 공식 인스타그램 최근 게시물(최대 6개)을 반환합니다. 공식 계정이 없거나 아직 받지 못했으면 available=false, posts=[]입니다. imageUrl은 이미지 게시물의 원본, 영상의 썸네일, 여러 장 게시물의 첫 이미지이며 없으면 null입니다. imageUrl은 인스타그램 CDN 주소라 시간이 지나면 만료될 수 있습니다. 요청 본문은 없습니다.',
  })
  @ApiParam(festivalId)
  @ApiResponse({
    status: 200,
    description: '공식 인스타그램 최근 게시물',
    schema: {
      type: 'object',
      example: {
        code: 'SUCCESS',
        data: {
          festivalId: 'fst_01234567',
          available: true,
          account: {
            username: 'grandmintfestival',
            url: 'https://www.instagram.com/grandmintfestival/',
          },
          fetchedAt: '2026-11-20T09:00:00.000Z',
          posts: [
            {
              id: '17900000000000000',
              caption: '타임테이블이 변경되었습니다.',
              mediaType: 'IMAGE',
              imageUrl: 'https://scontent.cdninstagram.com/v/example.jpg',
              permalink: 'https://www.instagram.com/p/EXAMPLE/',
              postedAt: '2026-11-20T08:55:00.000Z',
            },
          ],
        },
        message: '성공적으로 처리되었습니다.',
      },
    },
  })
  @ApiResponse({
    status: 404,
    description: '발행된 축제가 없습니다.',
    schema: jsonErrorSchema('FESTIVAL_NOT_FOUND'),
  })
  async officialNews(@Param('id') id: string, @Res() response: Response) {
    const body = withRequestedFestivalId(
      await this.service.officialNews(id),
      id,
    );
    response.setHeader('Cache-Control', 'public, max-age=60');
    this.send(response, body);
  }

  @Get(':id/live')
  @ApiOperation({
    summary: '축제 라이브 보드',
    description:
      '최근 공개 깃발 상태와 로그인 사용자의 팔로우·크루 정보를 반환합니다. 기기별 분당 최대 4회입니다. 요청 본문은 없습니다.',
  })
  @ApiParam(festivalId)
  @ApiHeader({
    name: 'X-Device-Id',
    required: true,
    description: '클라이언트 설치별 UUID',
  })
  @ApiHeader({
    name: 'If-None-Match',
    required: false,
    description: '이전 라이브 응답의 ETag. 상태가 같으면 304.',
  })
  @ApiHeader({
    name: 'Authorization',
    required: false,
    description:
      '선택 사항. 로그인 사용자는 Bearer 앱 access token을 보내면 me 필드를 받습니다.',
  })
  @ApiResponse({
    status: 200,
    description: '현재 라이브 보드',
    schema: {
      type: 'object',
      example: {
        code: 'SUCCESS',
        data: {
          festivalId: 'fst_01234567',
          setOverrides: [],
          activeFlags: [],
          me: null,
          serverAt: '2026-10-20T09:00:00Z',
        },
        message: '성공적으로 처리되었습니다.',
      },
    },
  })
  @ApiResponse({ status: 304, description: '라이브 상태 변경 없음' })
  @ApiResponse({
    status: 400,
    description: '기기 UUID 형식 오류',
    schema: jsonErrorSchema('VALIDATION'),
  })
  @ApiResponse({
    status: 401,
    description: '전달된 Bearer 토큰이 유효하지 않습니다.',
    schema: jsonErrorSchema('UNAUTHORIZED'),
  })
  @ApiResponse({
    status: 429,
    description: '기기별 요청 횟수 초과. Retry-After 헤더를 확인하세요.',
    schema: jsonErrorSchema('RATE_LIMITED'),
  })
  @ApiResponse({
    status: 503,
    description:
      '요청 제한 기록 정리를 확인할 수 없어 라이브 조회를 잠시 중단함',
    schema: jsonErrorSchema('SERVICE_UNAVAILABLE'),
  })
  async live(
    @Param('id') id: string,
    @Headers('x-device-id') deviceId: string | undefined,
    @Headers('authorization') authorization: string | undefined,
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res() response: Response,
  ) {
    try {
      const { body, etag } = await this.liveService.board(
        canonicalFestivalId(id),
        deviceId,
        authorization,
      );
      response.setHeader('Cache-Control', 'private, max-age=30');
      response.setHeader('Vary', 'Authorization');
      response.setHeader('X-Poll-After', '30');
      this.send(
        response,
        withRequestedFestivalId(body, id),
        envelopeEtag(etag),
        ifNoneMatch,
      );
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() === 429) {
        const detail = error.getResponse();
        const seconds =
          typeof detail === 'object' &&
          detail !== null &&
          'retryAfter' in detail
            ? Number(detail.retryAfter)
            : 60;
        response.setHeader(
          'Retry-After',
          String(Number.isFinite(seconds) ? seconds : 60),
        );
      }
      throw error;
    }
  }
}
