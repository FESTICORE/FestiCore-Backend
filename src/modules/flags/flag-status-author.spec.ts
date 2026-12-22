import {
  DataSource,
  EntityManager,
  IsNull,
  MoreThanOrEqual,
  Not,
} from 'typeorm';
import { AdminFestival } from '../admin/festival/festival.entity';
import { User } from '../auth/entity/user.entity';
import {
  Flag,
  FlagBearer,
  FlagIdempotency,
  FlagStatusEvent,
} from './flag.entity';
import { FlagsService } from './flags.service';

describe('깃발 상태를 바꾼 기수', () => {
  function setup() {
    const flag: Flag = Object.assign(new Flag(), {
      id: 'flg_1',
      festivalId: 'fst_1',
      visibility: 'public',
      status: 'active' as const,
      zoneId: 'zone_a',
      activity: 'slam' as const,
      statusUpdatedAt: new Date('2026-10-20T00:00:00.000Z'),
      statusUpdatedBy: 'usr_owner',
      createdAt: new Date('2026-10-20T00:00:00.000Z'),
      restartDate: null,
      followerCount: 3,
      planVisible: true,
      plan: [],
      tags: ['slam'],
      hidden: false,
      reportCount: 0,
    });
    const saveFlag = jest.fn((value: Flag) => Promise.resolve(value));
    const query = {
      setLock: jest.fn(),
      where: jest.fn(),
      getOne: jest.fn().mockResolvedValue(flag),
      getCount: jest.fn().mockResolvedValue(0),
    };
    query.setLock.mockReturnValue(query);
    query.where.mockReturnValue(query);
    const idempotency = {
      findOne: jest.fn().mockResolvedValue(null),
      create: (value: unknown) => value,
      save: jest.fn().mockResolvedValue(undefined),
    };
    const manager = {
      query: jest.fn().mockResolvedValue([]),
      getRepository: jest.fn((entity: unknown) => {
        if (entity === Flag)
          return {
            createQueryBuilder: () => query,
            save: saveFlag,
            findOne: jest.fn().mockResolvedValue(flag),
          };
        if (entity === FlagBearer)
          return {
            exists: jest.fn().mockResolvedValue(true),
            delete: jest.fn().mockResolvedValue(undefined),
          };
        if (entity === FlagStatusEvent)
          return {
            createQueryBuilder: () => query,
            save: jest.fn().mockResolvedValue(undefined),
          };
        if (entity === FlagIdempotency) return idempotency;
        if (entity === AdminFestival)
          return {
            findOne: jest
              .fn()
              .mockResolvedValue({ published: { zones: [{ id: 'zone_b' }] } }),
          };
        if (entity === User)
          return {
            findOne: jest
              .fn()
              .mockResolvedValue({ id: 'usr_co', nickname: '민지' }),
          };
        throw new Error('unexpected repository');
      }),
    } as unknown as EntityManager;
    const findEvent = jest.fn().mockResolvedValue(null);
    const service = Object.create(FlagsService.prototype) as FlagsService;
    Reflect.set(service, 'db', {
      getRepository: () => ({ findOne: findEvent }),
      transaction: (work: (value: EntityManager) => Promise<unknown>) =>
        work(manager),
    } as unknown as DataSource);
    Reflect.set(service, 'flags', {
      findOne: jest.fn().mockResolvedValue(flag),
    });
    Reflect.set(service, 'festivals', {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue({ published: { zones: [] } }),
    });
    Reflect.set(service, 'bearers', {
      findOne: jest.fn().mockResolvedValue({ userId: 'usr_co' }),
      find: jest
        .fn()
        .mockResolvedValue([{ userId: 'usr_owner' }, { userId: 'usr_co' }]),
    });
    Reflect.set(service, 'users', {
      findByIds: jest.fn().mockResolvedValue([
        { id: 'usr_owner', nickname: '로이' },
        { id: 'usr_co', nickname: '민지' },
      ]),
    });
    Reflect.set(service, 'socialNotifications', {
      enqueueFlagStatus: jest.fn().mockResolvedValue(undefined),
    });
    Reflect.set(service, 'liveActivity', {
      enqueueFestival: jest.fn().mockResolvedValue(undefined),
    });
    return { service, flag, saveFlag, findEvent };
  }

  it.each([
    ['존', { zoneId: 'zone_a', zoneLabel: null }],
    ['직접 입력', { zoneId: null, zoneLabel: '푸드존 앞' }],
  ])('종료한 깃발은 마지막 %s 위치를 보낸다', async (_, place) => {
    const { service, flag, findEvent } = setup();
    flag.status = 'ended';
    findEvent.mockResolvedValue({ ...place, userId: 'usr_owner' });
    const view = await service.bearerView('flg_1', 'usr_co');
    expect(view.lastPlace).toEqual(place);
  });

  it('종료하지 않은 깃발은 이력을 찾지 않는다', async () => {
    const { service, findEvent } = setup();
    const view = await service.bearerView('flg_1', 'usr_co');
    expect(view.lastPlace).toBeNull();
    expect(findEvent).not.toHaveBeenCalled();
  });

  it('위치 기록이 없으면 null이다', async () => {
    const { service, flag } = setup();
    flag.status = 'ended';
    const view = await service.bearerView('flg_1', 'usr_co');
    expect(view.lastPlace).toBeNull();
  });

  it('지난 날 기록은 빼도록 KST 오늘 0시 이후만 최신순으로 찾는다', async () => {
    jest.useFakeTimers({ now: new Date('2026-10-20T15:30:00.000Z') });
    try {
      const { service, flag, findEvent } = setup();
      flag.status = 'ended';
      await service.bearerView('flg_1', 'usr_co');
      const createdAt = MoreThanOrEqual(new Date('2026-10-20T15:00:00.000Z'));
      expect(findEvent).toHaveBeenCalledWith({
        where: [
          { flagId: 'flg_1', createdAt, zoneId: Not(IsNull()) },
          { flagId: 'flg_1', createdAt, zoneLabel: Not(IsNull()) },
        ],
        order: { createdAt: 'DESC' },
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('기수 상세는 마지막으로 바꾼 기수의 닉네임을 보여 준다', async () => {
    const { service } = setup();
    const view = await service.bearerView('flg_1', 'usr_co');
    expect(view.status.updatedBy).toEqual({
      userId: 'usr_owner',
      nickname: '로이',
    });
  });

  it('비공개 계획도 기수 본인 상세에는 그대로 보낸다', async () => {
    const { service, flag } = setup();
    flag.planVisible = false;
    flag.plan = ['set_1', 'set_2'];
    const view = await service.bearerView('flg_1', 'usr_co');
    expect(view.flag.planVisible).toBe(false);
    expect(view.flag.plan).toEqual(['set_1', 'set_2']);
  });

  it('상태를 바꾸면 요청한 기수를 저장하고 응답에 담는다', async () => {
    const { service, saveFlag } = setup();
    const clientAt = new Date().toISOString();
    const result = await service.status('flg_1', 'usr_co', 'key-1', {
      clientAt,
      zoneId: 'zone_b',
    });
    expect(saveFlag).toHaveBeenCalledWith(
      expect.objectContaining({ zoneId: 'zone_b', statusUpdatedBy: 'usr_co' }),
    );
    expect(saveFlag.mock.calls[0][0].statusClientAt?.getTime()).toBe(
      Date.parse(clientAt),
    );
    expect(result).toMatchObject({
      zoneId: 'zone_b',
      updatedBy: { userId: 'usr_co', nickname: '민지' },
    });
  });

  it('같은 clientAt으로 같은 상태를 다시 보내면 쓰지 않고 현재 상태를 돌려준다', async () => {
    const { service, flag, saveFlag } = setup();
    const clientAt = new Date('2026-10-20T00:00:00.000Z');
    flag.statusClientAt = clientAt;
    const result = await service.status('flg_1', 'usr_co', 'key-2', {
      clientAt: clientAt.toISOString(),
      zoneId: 'zone_a',
    });
    expect(saveFlag).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      zoneId: 'zone_a',
      updatedBy: { userId: 'usr_owner' },
    });
  });
  it('소유자가 기수 모드를 끈 깃발은 공동 기수의 쓰기도 409 BEARER_MODE_OFF로 막고 기수 상세는 연다', async () => {
    const { service, flag, saveFlag } = setup();
    flag.ownerPaused = true;
    flag.ownerId = 'usr_co';
    const off = { response: { code: 'BEARER_MODE_OFF' }, status: 409 };
    await expect(
      service.status('flg_1', 'usr_co', 'key-3', {
        clientAt: new Date().toISOString(),
        zoneId: 'zone_b',
      }),
    ).rejects.toMatchObject(off);
    await expect(
      service.patch('flg_1', 'usr_co', { bio: '바꿔요' }),
    ).rejects.toMatchObject(off);
    await expect(service.invite('flg_1', 'usr_co')).rejects.toMatchObject(off);
    await expect(
      service.uploadPhoto('flg_1', 'usr_co', undefined),
    ).rejects.toMatchObject(off);
    flag.ownerId = 'usr_owner';
    await expect(
      service.removeBearer('flg_1', 'usr_co', 'usr_co'),
    ).rejects.toMatchObject(off);
    expect(saveFlag).not.toHaveBeenCalled();
    await expect(service.bearerView('flg_1', 'usr_co')).resolves.toMatchObject({
      hidden: false,
    });
  });
});
