import {
  ForbiddenException,
  INestApplication,
  ValidationPipe,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import request from 'supertest';
import { App } from 'supertest/types';
import { AllExceptionsFilter } from '../src/common/filters/all-exceptions.filter';
import { ResponseInterceptor } from '../src/common/interceptors/response.interceptor';
import { AdminAuthService } from '../src/modules/admin/auth/admin-auth.service';
import { AdminSessionGuard } from '../src/modules/admin/auth/admin-session.guard';
import { JwtAuthGuard } from '../src/modules/auth/guard/jwt-auth.guard';
import { CurrentTermsGuard } from '../src/modules/auth/guard/current-terms.guard';
import { CURRENT_TERMS_VERSION } from '../src/modules/auth/service/auth.service';
import { User } from '../src/modules/auth/entity/user.entity';
import {
  AdminFlagsController,
  BearerController,
  FlagsController,
  MyFlagsController,
} from '../src/modules/flags/flags.controller';
import { FlagsService } from '../src/modules/flags/flags.service';

describe('Flags HTTP authorization (e2e)', () => {
  const previousTermsEnforcement = process.env.CURRENT_TERMS_ENFORCED;
  let app: INestApplication;
  let server: App;
  let jwt: JwtService;
  const service = {
    detail: jest.fn().mockResolvedValue({ flagId: 'flag-1' }),
    readPhoto: jest.fn().mockResolvedValue(Buffer.from('photo')),
    bearerView: jest.fn().mockResolvedValue({ flagId: 'flag-1' }),
    follow: jest.fn().mockResolvedValue({ following: true }),
    unfollow: jest.fn().mockResolvedValue({ following: false }),
    block: jest
      .fn()
      .mockResolvedValue({ flagId: 'flag-1', blockedFlagIds: ['flag-1'] }),
    blockedFlagIds: jest.fn().mockResolvedValue(['flag-1']),
    claim: jest.fn().mockResolvedValue({ flagId: 'flag-1', isNew: true }),
    createCodes: jest.fn().mockResolvedValue({ codes: [] }),
    listCodes: jest.fn().mockResolvedValue({ items: [] }),
    blocked: jest.fn().mockResolvedValue({ items: [] }),
    pinnedFlag: jest.fn().mockResolvedValue({ pinnedFlagId: null, flag: null }),
    myBearerFlags: jest.fn().mockResolvedValue({ items: [] }),
    register: jest.fn().mockResolvedValue({ flagId: 'flag-2', isNew: true }),
    setBearerMode: jest.fn().mockResolvedValue({ bearerMode: false }),
    transferFestival: jest
      .fn()
      .mockResolvedValue({ flagId: 'flag-1', festivalId: 'fst-2' }),
  };
  const adminAuth = {
    findActiveByUserId: jest
      .fn()
      .mockRejectedValue(new ForbiddenException('관리자 권한이 없습니다.')),
  };
  const accessSecret = 'flags-test-access-secret';
  let acceptedTerms = true;

  beforeAll(async () => {
    process.env.CURRENT_TERMS_ENFORCED = 'true';
    const moduleRef = await Test.createTestingModule({
      imports: [JwtModule.register({})],
      controllers: [
        FlagsController,
        BearerController,
        MyFlagsController,
        AdminFlagsController,
      ],
      providers: [
        { provide: FlagsService, useValue: service },
        { provide: AdminAuthService, useValue: adminAuth },
        {
          provide: ConfigService,
          useValue: {
            get: (key: string) =>
              ({
                'auth.jwt.accessSecret': accessSecret,
                ADMIN_WEB_URL: 'https://admin.example.com',
              })[key],
          },
        },
        AdminSessionGuard,
        JwtAuthGuard,
        CurrentTermsGuard,
        {
          provide: getRepositoryToken(User),
          useValue: {
            findOne: jest.fn().mockImplementation(() =>
              Promise.resolve({
                id: 'user-1',
                provider: 'google',
                termsAcceptedAt: acceptedTerms ? new Date('2026-10-22') : null,
                termsVersion: acceptedTerms ? CURRENT_TERMS_VERSION : null,
              }),
            ),
          },
        },
        { provide: APP_FILTER, useClass: AllExceptionsFilter },
        { provide: APP_INTERCEPTOR, useClass: ResponseInterceptor },
        { provide: APP_GUARD, useExisting: JwtAuthGuard },
        { provide: APP_GUARD, useExisting: AdminSessionGuard },
      ],
    }).compile();
    jwt = moduleRef.get(JwtService);
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.listen(0);
    server = app.getHttpServer() as App;
  });

  afterAll(async () => {
    await app.close();
    if (previousTermsEnforcement === undefined)
      delete process.env.CURRENT_TERMS_ENFORCED;
    else process.env.CURRENT_TERMS_ENFORCED = previousTermsEnforcement;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    acceptedTerms = true;
    adminAuth.findActiveByUserId.mockRejectedValue(
      new ForbiddenException('관리자 권한이 없습니다.'),
    );
  });

  const accessToken = async () =>
    jwt.signAsync(
      { sub: 'user-1', provider: 'google', typ: 'access' },
      { secret: accessSecret },
    );

  it('공개 상세는 익명 요청을 허용하며 공유 캐시를 사용하지 않는다', async () => {
    const response = await request(server)
      .get('/api/v1/flags/flag-1')
      .expect(200);
    expect((response.body as { data: unknown }).data).toEqual({
      flagId: 'flag-1',
    });
    expect(response.headers['cache-control']).toBe('private, max-age=30');
  });

  it('차단 목록과 차단은 로그인과 약관 동의를 요구하고 blocked를 깃발 ID로 잡지 않는다', async () => {
    await request(server).get('/api/v1/flags/blocked').expect(401);
    await request(server).post('/api/v1/flags/flag-1/block').expect(401);
    const token = await accessToken();
    const list = await request(server)
      .get('/api/v1/flags/blocked')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect((list.body as { data: unknown }).data).toEqual({
      flagIds: ['flag-1'],
    });
    expect(service.blockedFlagIds).toHaveBeenCalledWith('user-1');
    expect(service.detail).not.toHaveBeenCalled();
    const blocked = await request(server)
      .post('/api/v1/flags/flag-1/block')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect((blocked.body as { data: unknown }).data).toEqual({
      flagId: 'flag-1',
      blockedFlagIds: ['flag-1'],
    });
    expect(service.block).toHaveBeenCalledWith('flag-1', 'user-1');
    acceptedTerms = false;
    const denied = await request(server)
      .post('/api/v1/flags/flag-1/block')
      .set('Authorization', `Bearer ${token}`)
      .expect(403);
    expect((denied.body as { code: string }).code).toBe('TERMS_REQUIRED');
  });

  it('공개 사진은 인증 없이 볼 수 있고 이미지 응답에 MIME 고정과 nosniff를 적용한다', async () => {
    const response = await request(server)
      .get('/api/v1/flags/flag-1/photo')
      .expect(200);
    expect(response.headers['content-type']).toMatch(/^image\/webp/);
    expect(response.headers['x-content-type-options']).toBe('nosniff');
  });

  it('기수 전용 조회와 팔로우는 익명 요청을 거부한다', async () => {
    await request(server).get('/api/v1/flags/flag-1/bearer').expect(401);
    await request(server)
      .put('/api/v1/flags/flag-1/follow')
      .set('Idempotency-Key', 'follow-1')
      .expect(401);
    expect(service.bearerView).not.toHaveBeenCalled();
    expect(service.follow).not.toHaveBeenCalled();
  });

  it('기수 전용 조회는 refresh JWT를 거부하고 access JWT를 허용한다', async () => {
    const refresh = await jwt.signAsync(
      { sub: 'user-1', provider: 'google', typ: 'refresh' },
      { secret: accessSecret },
    );
    await request(server)
      .get('/api/v1/flags/flag-1/bearer')
      .set('Authorization', `Bearer ${refresh}`)
      .expect(401);
    const response = await request(server)
      .get('/api/v1/flags/flag-1/bearer')
      .set('Authorization', `Bearer ${await accessToken()}`)
      .expect(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect((response.body as { data: unknown }).data).toEqual({
      flagId: 'flag-1',
    });
  });

  it('약관 동의 전에는 계정 쓰기를 막고 조회를 허용하며 동의 후 쓰기를 허용한다', async () => {
    const token = await accessToken();
    acceptedTerms = false;
    const denied = await request(server)
      .put('/api/v1/flags/flag-1/follow')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', 'follow-terms')
      .expect(403);
    expect((denied.body as { code: string }).code).toBe('TERMS_REQUIRED');
    expect(service.follow).not.toHaveBeenCalled();
    await request(server)
      .delete('/api/v1/flags/flag-1/follow')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(service.unfollow).toHaveBeenCalledWith('flag-1', 'user-1');
    await request(server)
      .get('/api/v1/flags/flag-1/bearer')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    acceptedTerms = true;
    await request(server)
      .put('/api/v1/flags/flag-1/follow')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', 'follow-terms')
      .expect(200);
    expect(service.follow).toHaveBeenCalledWith(
      'flag-1',
      'user-1',
      'follow-terms',
    );
  });

  it('약관 화면 배포 전에는 기존 앱의 쓰기 요청을 유지한다', async () => {
    acceptedTerms = false;
    process.env.CURRENT_TERMS_ENFORCED = 'false';
    try {
      await request(server)
        .put('/api/v1/flags/flag-1/follow')
        .set('Authorization', `Bearer ${await accessToken()}`)
        .set('Idempotency-Key', 'follow-rollout')
        .expect(200);
      expect(service.follow).toHaveBeenCalledTimes(1);
    } finally {
      process.env.CURRENT_TERMS_ENFORCED = 'true';
    }
  });

  it('기수 코드 등록도 약관 동의 전에는 거부하고 동의 후 허용한다', async () => {
    const token = await accessToken();
    const claim = () =>
      request(server)
        .post('/api/v1/bearer/claim')
        .set('Authorization', `Bearer ${token}`)
        .send({ festivalId: 'fst-1', code: 'ABC234' });
    acceptedTerms = false;
    const denied = await claim().expect(403);
    expect((denied.body as { code: string }).code).toBe('TERMS_REQUIRED');
    expect(service.claim).not.toHaveBeenCalled();
    acceptedTerms = true;
    await claim().expect(200);
    expect(service.claim).toHaveBeenCalledTimes(1);
  });

  it('관리자 권한이 없는 사용자 JWT는 관리자 코드 목록을 거부한다', async () => {
    await request(server)
      .get('/api/v1/admin/festivals/festival-1/bearer-codes')
      .set('Authorization', `Bearer ${await accessToken()}`)
      .expect(403);
    expect(service.listCodes).not.toHaveBeenCalled();
  });

  it('viewer JWT는 차단 내역을 조회하고 minBlocks를 전달한다', async () => {
    const token = await accessToken();
    adminAuth.findActiveByUserId.mockResolvedValueOnce({
      id: 'admin-1',
      email: 'admin@example.com',
      role: 'viewer',
    });
    const response = await request(server)
      .get('/api/v1/admin/flags/blocked?minBlocks=2')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect((response.body as { data: unknown }).data).toEqual({ items: [] });
    expect(service.blocked).toHaveBeenCalledWith(2);
    await request(server).get('/api/v1/admin/flags/blocked').expect(401);
  });

  it('viewer JWT는 코드 생성을 거부하고 editor JWT는 허용한다', async () => {
    const token = await accessToken();
    const create = () =>
      request(server)
        .post('/api/v1/admin/festivals/festival-1/bearer-codes')
        .set('Authorization', `Bearer ${token}`)
        .set('Origin', 'https://admin.example.com')
        .send({ count: 1 });
    adminAuth.findActiveByUserId.mockResolvedValueOnce({
      id: 'admin-1',
      email: 'admin@example.com',
      role: 'viewer',
    });
    await create().expect(403);
    expect(service.createCodes).not.toHaveBeenCalled();

    adminAuth.findActiveByUserId.mockResolvedValueOnce({
      id: 'admin-1',
      email: 'admin@example.com',
      role: 'editor',
    });
    const response = await create().expect(201);
    expect((response.body as { data: unknown }).data).toEqual({ codes: [] });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(service.createCodes).toHaveBeenCalledWith(
      'festival-1',
      { count: 1 },
      'admin-1',
    );
  });

  it('내 대표 깃발·기수 깃발 조회와 코드 없는 기수 등록은 익명 요청을 거부한다', async () => {
    await request(server).get('/api/v1/me/pinned-flag').expect(401);
    await request(server).get('/api/v1/me/bearer-flags').expect(401);
    await request(server)
      .post('/api/v1/bearer/register')
      .set('Idempotency-Key', 'register-1')
      .send({ festivalId: 'fst-1', name: '새 깃발' })
      .expect(401);
    expect(service.pinnedFlag).not.toHaveBeenCalled();
    expect(service.myBearerFlags).not.toHaveBeenCalled();
    expect(service.register).not.toHaveBeenCalled();
  });

  it('대표 깃발이 없으면 200과 null 값을 저장 없이 돌려준다', async () => {
    const response = await request(server)
      .get('/api/v1/me/pinned-flag')
      .set('Authorization', `Bearer ${await accessToken()}`)
      .expect(200);
    expect((response.body as { data: unknown }).data).toEqual({
      pinnedFlagId: null,
      flag: null,
    });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(service.pinnedFlag).toHaveBeenCalledWith('user-1');
  });

  it('기수 깃발 목록은 토큰 사용자와 선택 축제로 조회하고 약관 미동의여도 읽을 수 있다', async () => {
    acceptedTerms = false;
    const response = await request(server)
      .get('/api/v1/me/bearer-flags?festivalId=fst-1')
      .set('Authorization', `Bearer ${await accessToken()}`)
      .expect(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(service.myBearerFlags).toHaveBeenCalledWith('user-1', 'fst-1');
  });

  it('코드 없는 기수 등록은 약관 동의와 멱등키가 필요하고 201로 응답한다', async () => {
    const token = await accessToken();
    const body = { festivalId: 'fst-1', name: '새 깃발' };
    acceptedTerms = false;
    const denied = await request(server)
      .post('/api/v1/bearer/register')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', 'register-1')
      .send(body)
      .expect(403);
    expect((denied.body as { code: string }).code).toBe('TERMS_REQUIRED');
    acceptedTerms = true;
    const missingKey = await request(server)
      .post('/api/v1/bearer/register')
      .set('Authorization', `Bearer ${token}`)
      .send(body)
      .expect(400);
    expect((missingKey.body as { code: string }).code).toBe('VALIDATION');
    expect(service.register).not.toHaveBeenCalled();
    const response = await request(server)
      .post('/api/v1/bearer/register')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', 'register-1')
      .send(body)
      .expect(201);
    expect((response.body as { data: unknown }).data).toEqual({
      flagId: 'flag-2',
      isNew: true,
    });
    expect(service.register).toHaveBeenCalledWith('user-1', 'register-1', body);
  });

  it('깃발 축제 이동은 인증·약관 동의·멱등키가 필요하고 200으로 응답한다', async () => {
    const body = { fromFestivalId: 'fst-1', toFestivalId: 'fst-2' };
    await request(server)
      .post('/api/v1/flags/flag-1/festival-transfer')
      .set('Idempotency-Key', 'transfer-1')
      .send(body)
      .expect(401);
    const token = await accessToken();
    acceptedTerms = false;
    const denied = await request(server)
      .post('/api/v1/flags/flag-1/festival-transfer')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', 'transfer-1')
      .send(body)
      .expect(403);
    expect((denied.body as { code: string }).code).toBe('TERMS_REQUIRED');
    acceptedTerms = true;
    const missingKey = await request(server)
      .post('/api/v1/flags/flag-1/festival-transfer')
      .set('Authorization', `Bearer ${token}`)
      .send(body)
      .expect(400);
    expect((missingKey.body as { code: string }).code).toBe('VALIDATION');
    expect(service.transferFestival).not.toHaveBeenCalled();
    const response = await request(server)
      .post('/api/v1/flags/flag-1/festival-transfer')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', 'transfer-1')
      .send(body)
      .expect(200);
    expect((response.body as { data: unknown }).data).toEqual({
      flagId: 'flag-1',
      festivalId: 'fst-2',
    });
    expect(service.transferFestival).toHaveBeenCalledWith(
      'flag-1',
      'user-1',
      'transfer-1',
      body,
    );
  });

  it('페스티벌 추가·제외와 상태 변경은 약관 미동의면 403이고 추가 키는 128자까지다', async () => {
    const token = await accessToken();
    acceptedTerms = false;
    for (const call of [
      request(server).post('/api/v1/flags/flag-1/festivals'),
      request(server).delete('/api/v1/flags/flag-1/festivals/fst-1'),
      request(server).post('/api/v1/flags/flag-1/status'),
    ]) {
      const denied = await call
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', 'key-1')
        .expect(403);
      expect((denied.body as { code: string }).code).toBe('TERMS_REQUIRED');
    }
    acceptedTerms = true;
    await request(server)
      .post('/api/v1/flags/flag-1/festivals')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', 'k'.repeat(129))
      .send({ festivalIds: ['fst-1'] })
      .expect(400);
  });

  it('기수 모드 변경은 enabled boolean 하나만 받고 다른 필드·빈 본문은 400이다', async () => {
    const token = await accessToken();
    await request(server)
      .put('/api/v1/me/bearer-mode')
      .send({ enabled: false })
      .expect(401);
    for (const body of [
      {},
      { enabled: 'false' },
      { enabled: null },
      { enabled: false, flagId: 'flag-1' },
    ])
      await request(server)
        .put('/api/v1/me/bearer-mode')
        .set('Authorization', `Bearer ${token}`)
        .send(body)
        .expect(400);
    expect(service.setBearerMode).not.toHaveBeenCalled();
    const response = await request(server)
      .put('/api/v1/me/bearer-mode')
      .set('Authorization', `Bearer ${token}`)
      .send({ enabled: false })
      .expect(200);
    expect((response.body as { data: unknown }).data).toEqual({
      bearerMode: false,
    });
    expect(service.setBearerMode).toHaveBeenCalledWith('user-1', false);
  });
});
