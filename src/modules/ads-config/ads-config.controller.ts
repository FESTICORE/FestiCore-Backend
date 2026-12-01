import { Controller, Get, Header } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Public } from '../auth/decorator/public.decorator';

const PLACEMENTS = [
  'festivalList',
  'liveBoard',
  'flagDirectory',
  'flagDetail',
  'checklist',
  'profile',
] as const;

@ApiTags('Config')
@Public()
@Controller('config')
export class AdsConfigController {
  constructor(private readonly config: ConfigService) {}

  @Get('ads')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '광고 공급자 및 활성 광고 위치 조회' })
  @ApiResponse({
    status: 200,
    schema: {
      example: {
        code: 'SUCCESS',
        data: { provider: 'admob', enabled: false, placements: [] },
        message: '성공적으로 처리되었습니다.',
      },
    },
  })
  ads() {
    const allowlist = this.config.get<unknown>('ADMOB_PLACEMENTS');
    const requested =
      typeof allowlist === 'string'
        ? [...new Set(allowlist.split(',').map((value) => value.trim()))]
        : [];
    const placements = PLACEMENTS.filter((id) => requested.includes(id));
    const enabled =
      this.config.get<unknown>('ADMOB_ENABLED') === 'true' &&
      placements.length > 0 &&
      placements.length === requested.length;
    return {
      provider: 'admob' as const,
      enabled,
      placements: enabled ? placements : [],
    };
  }
}
