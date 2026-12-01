import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import type { Server } from 'node:http';
import request from 'supertest';
import { ResponseInterceptor } from '../../common/interceptors/response.interceptor';
import { User } from '../auth/entity/user.entity';
import { JwtAuthGuard } from '../auth/guard/jwt-auth.guard';
import { AdsConfigController } from './ads-config.controller';

describe('광고 설정 HTTP 계약', () => {
  const path = '/api/v1/config/ads';
  const disabled = { provider: 'admob', enabled: false, placements: [] };
  let env: Record<string, unknown>;
  let requestApp: ReturnType<typeof request>;
  let app: INestApplication;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [AdsConfigController],
      providers: [
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: getRepositoryToken(User), useValue: {} },
        JwtService,
        {
          provide: ConfigService,
          useValue: { get: (key: string) => env[key] },
        },
      ],
    }).compile();
    app = module.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalInterceptors(new ResponseInterceptor());
    await app.init();
    requestApp = request(app.getHttpServer() as Server);
  });

  beforeEach(() => {
    env = {};
  });

  afterAll(async () => {
    await app?.close();
  });

  it('무인증 기본 응답은 캐시 없이 모든 광고 위치를 끈다', async () => {
    await requestApp
      .get(path + '?enabled=true')
      .expect('cache-control', 'no-store')
      .expect(200, {
        code: 'SUCCESS',
        data: disabled,
        message: '성공적으로 처리되었습니다.',
      });
  });

  it('명시 활성화와 올바른 목록은 중복 없이 허용 위치만 공개한다', async () => {
    env = {
      ADMOB_ENABLED: 'true',
      ADMOB_PLACEMENTS: ' profile, liveBoard, profile, checklist ',
    };
    await requestApp
      .get(path)
      .expect('cache-control', 'no-store')
      .expect(200, {
        code: 'SUCCESS',
        data: {
          provider: 'admob',
          enabled: true,
          placements: ['liveBoard', 'checklist', 'profile'],
        },
        message: '성공적으로 처리되었습니다.',
      });
  });

  it.each([
    ['false', 'liveBoard'],
    ['TRUE', 'liveBoard'],
    [true, 'liveBoard'],
    ['true', undefined],
    ['true', ''],
    ['true', 'liveBoard,unknown'],
    ['true', 'liveBoard,'],
    ['true', ['liveBoard']],
  ])(
    '잘못된 활성화 값 %p 또는 허용 목록 %p에서는 광고를 끈다',
    async (enabled, placements) => {
      env = { ADMOB_ENABLED: enabled, ADMOB_PLACEMENTS: placements };
      await requestApp.get(path).expect(200, {
        code: 'SUCCESS',
        data: disabled,
        message: '성공적으로 처리되었습니다.',
      });
    },
  );
});
