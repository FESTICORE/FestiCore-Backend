import {
  Controller,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Res,
} from '@nestjs/common';
import { ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { ImageStorageService } from '../storage/image-storage.service';
import { Public } from '../auth/decorator/public.decorator';
import { SOHYANG_COMMONS_SEED } from '../admin/crawl/service/sohyang-commons-profile';
import { PublicFestivalService } from './public-festival.service';
import {
  artistPlaceholderName,
  renderArtistPlaceholder,
} from './artist-placeholder';

@ApiTags('Public Festivals')
@Public()
// 한 상세 화면이 출연진 사진을 수십 장 요청하므로 전역 API 한도(분당 100회) 대신 이미지 전용 한도를 둔다.
@Throttle({ default: { ttl: 60_000, limit: 600 } })
@Controller('festivals')
export class PublicFestivalMapController {
  constructor(
    private readonly storage: ImageStorageService,
    private readonly festivals: PublicFestivalService,
  ) {}

  @Get('images/:imageId.webp')
  @ApiOperation({
    summary: '수집한 공식 축제 포스터',
    description: '서버에 검증·보관한 WebP 포스터를 반환합니다.',
  })
  @ApiParam({ name: 'imageId', description: '수집 이미지 UUID' })
  @ApiResponse({
    status: 200,
    description: 'WebP 포스터',
    content: { 'image/webp': { schema: { type: 'string', format: 'binary' } } },
  })
  @ApiResponse({ status: 404, description: '포스터를 찾을 수 없음' })
  async poster(
    @Param('imageId', new ParseUUIDPipe()) imageId: string,
    @Res() response: Response,
  ) {
    const poster = await this.festivals.findPublicPoster(imageId);
    if (!poster) throw new NotFoundException('포스터를 찾을 수 없습니다.');
    if (poster.seed === 'commons-approved-profile') {
      const { festivalId, festivalSourceUrl, artistName } = poster;
      if (
        !festivalId ||
        !festivalSourceUrl ||
        !artistName ||
        !(await this.festivals.hasCurrentArtist(
          festivalId,
          festivalSourceUrl,
          artistName,
        ))
      )
        throw new NotFoundException('포스터를 찾을 수 없습니다.');
    }
    const bytes = await this.storage.readCrawlImage(poster.objectKey);
    response
      .set({
        'Content-Type': 'image/webp',
        'Cache-Control':
          poster.seed === SOHYANG_COMMONS_SEED ||
          poster.seed === 'commons-approved-profile'
            ? 'no-store'
            : 'public, max-age=86400',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'X-Content-Type-Options': 'nosniff',
      })
      .send(bytes);
  }

  @Get('artist-placeholders/:key.webp')
  @ApiOperation({
    summary: '출연진 대체 이미지',
    description:
      '공식 사진이 없는 출연진의 이름 첫 글자 WebP. 경로 키는 이름의 base64url이며 얼굴을 만들지 않습니다.',
  })
  @ApiParam({ name: 'key', description: '출연진 이름의 base64url' })
  @ApiResponse({
    status: 200,
    description: 'WebP 대체 이미지',
    content: { 'image/webp': { schema: { type: 'string', format: 'binary' } } },
  })
  @ApiResponse({ status: 404, description: '형식이 올바르지 않음' })
  async artistPlaceholder(
    @Param('key') key: string,
    @Res() response: Response,
  ) {
    const name = artistPlaceholderName(key);
    if (!name) throw new NotFoundException('이미지를 찾을 수 없습니다.');
    response
      .set({
        'Content-Type': 'image/webp',
        'Cache-Control': 'public, max-age=604800, immutable',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'X-Content-Type-Options': 'nosniff',
      })
      .send(await renderArtistPlaceholder(name));
  }

  @Get(':id/maps/:imageId.webp')
  @ApiOperation({
    summary: '축제 지도 이미지',
    description: '업로드된 WebP 지도 이미지를 공개 URL로 조회합니다.',
  })
  @ApiParam({ name: 'id', example: 'fst_01234567' })
  @ApiParam({ name: 'imageId', description: '지도 이미지 UUID v4' })
  @ApiResponse({
    status: 200,
    description: 'WebP 지도 이미지',
    content: { 'image/webp': { schema: { type: 'string', format: 'binary' } } },
  })
  @ApiResponse({ status: 400, description: '잘못된 이미지 경로' })
  @ApiResponse({ status: 404, description: '이미지를 찾을 수 없음' })
  async read(
    @Param('id') id: string,
    @Param('imageId') imageId: string,
    @Res() response: Response,
  ) {
    const bytes = await this.storage.readFestivalMap(id, imageId);
    response
      .set({
        'Content-Type': 'image/webp',
        'Cache-Control': 'public, max-age=31536000, immutable',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'X-Content-Type-Options': 'nosniff',
      })
      .send(bytes);
  }
}
