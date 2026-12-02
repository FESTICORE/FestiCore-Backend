import { Controller, Get, Res } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Response } from 'express';
import { Public } from '../auth/decorator/public.decorator';

// AdMob 계정에서 확인한 공개 판매자 정보이며 자격 증명이 아니다.
const appAds = 'google.com, pub-4899603391202457, DIRECT, f08c47fec0942fa0\n';

@ApiExcludeController()
@Public()
@Controller('app-ads.txt')
export class AppAdsController {
  // Express는 GET과 같은 헤더를 유지하고 본문을 생략해 HEAD도 처리한다.
  @Get()
  get(@Res() response: Response): void {
    response
      .status(200)
      .type('text/plain')
      .set('Cache-Control', 'public, max-age=3600')
      .send(appAds);
  }
}
