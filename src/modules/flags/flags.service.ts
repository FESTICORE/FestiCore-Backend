import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
} from 'crypto';
import {
  DataSource,
  EntityManager,
  In,
  IsNull,
  MoreThanOrEqual,
  Not,
  Repository,
} from 'typeorm';
import { FLAG_BLOCKED_FOR_VIEWER } from './flag-block-visibility';
import { AdminFestival } from '../admin/festival/festival.entity';
import { AdminAuditService } from '../admin/audit/admin-audit.service';
import { User } from '../auth/entity/user.entity';
import {
  ImageStorageService,
  prepareFlagPhoto,
} from '../storage/image-storage.service';
import {
  Flag,
  FlagBearer,
  FlagBearerCode,
  FlagClaimAttempt,
  FlagFollow,
  FlagIdempotency,
  FlagPin,
  FlagReport,
  FlagStatusEvent,
  UserBlock,
} from './flag.entity';
import {
  bearerStatusView,
  forcedStatus,
  isRecord,
  nextStatus,
  repeatsAppliedStatus,
  statusView,
  validateAdminFlagInput,
  validateProfilePatch,
} from './flag-rules';
import {
  FlagClaimContext,
  FlagClaimThrottleService,
} from './flag-claim-throttle.service';
import { FlagPackSyncService } from './flag-pack-sync.service';
import { SocialNotificationService } from '../notification/social-notification.service';
import { LiveActivityService } from '../notification/live-activity.service';
import { hasFestivalZone } from '../../common/festival-zones';
import { crewArchiveTime } from '../crews/crew-archive-time';

const codeAlphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** 깃발 하나의 기수 한도: 원래 기수 1명 + 공동 기수 3명(Figma S10 "공동 기수 초대 0 / 3명"). */
export const MAX_FLAG_BEARERS = 4;
const coBearerFullMessage = '공동 기수는 원래 기수를 빼고 최대 3명입니다.';
function newCode(): string {
  return Array.from(
    randomBytes(6),
    (byte) => codeAlphabet[byte % codeAlphabet.length],
  ).join('');
}
/** 이름·소개·태그·사진은 묶음 공통이다. 나머지 필드는 페스티벌 행마다 따로다. */
const sharedProfileKeys = ['name', 'bio', 'tags', 'photoUrl', 'thumbUrl'];
function sharedFields(patch: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(patch).filter(([key]) => sharedProfileKeys.includes(key)),
  );
}

/** 묶음 조건. 원래 기수가 다르거나 없는 행에는 묶음 작업이 번지지 않는다. */
function groupWhere(flag: Flag) {
  return flag.groupId && flag.ownerId
    ? { groupId: flag.groupId, ownerId: flag.ownerId }
    : { id: flag.id };
}

function festivalIdList(value: unknown, min: number, max: number): string[] {
  if (
    !Array.isArray(value) ||
    value.length < min ||
    value.length > max ||
    !value.every((id) => typeof id === 'string' && id) ||
    new Set(value).size !== value.length
  )
    throw new BadRequestException({
      code: 'VALIDATION',
      message: `페스티벌 ID는 중복 없이 ${min}~${max}개여야 합니다.`,
    });
  return value as string[];
}

function festivalDates(festival: AdminFestival) {
  const pack = festival.published;
  const days = (Array.isArray(pack?.days) ? pack.days : []).filter(isRecord);
  const period = isRecord(pack?.eventPeriod) ? pack.eventPeriod : {};
  const dates = days
    .map((day) => day.date)
    .filter((date): date is string => typeof date === 'string')
    .sort();
  const date = (value: unknown) => (typeof value === 'string' ? value : null);
  return {
    name: typeof pack?.name === 'string' ? pack.name : '',
    startDate: dates[0] ?? date(period.firstDate),
    endDate: dates.at(-1) ?? date(period.lastDate),
  };
}

/** 발행본이 없는 축제의 행은 빼고 시작일 순으로 늘어놓는다. 초안의 이름·날짜는 내보내지 않는다. */
function flagFestivals(rows: Flag[], festivals: AdminFestival[]) {
  const byId = new Map(festivals.map((row) => [row.id, row]));
  return rows
    .flatMap((row) => {
      const festival = byId.get(row.festivalId);
      return festival?.published
        ? [
            {
              festivalId: row.festivalId,
              flagId: row.id,
              ...festivalDates(festival),
            },
          ]
        : [];
    })
    .sort(
      (a, b) =>
        (a.startDate ?? '9999').localeCompare(b.startDate ?? '9999') ||
        a.festivalId.localeCompare(b.festivalId),
    );
}

function festivalEnded(festival: AdminFestival): boolean {
  const days = festival.published?.days;
  const { endDate } = festivalDates(festival);
  return (
    Date.now() >=
    crewArchiveTime(
      Array.isArray(days) && days.length
        ? days
        : endDate
          ? [{ endsAt: `${endDate}T23:59:59+09:00` }]
          : [],
    )
  );
}

/** 동시 요청이 사전 확인을 함께 통과하면 고유 인덱스가 막는다. 그 오류를 기존 409 코드로 바꾼다. */
function uniqueConflict(cause: unknown, festivalId?: string): unknown {
  if (cause instanceof HttpException) return cause;
  const constraint =
    (cause as { code?: string; constraint?: string }).code === '23505'
      ? (cause as { constraint?: string }).constraint
      : undefined;
  if (constraint === 'IDX_flags_festival_name')
    return new ConflictException({
      code: 'FLAG_NAME_TAKEN',
      message: '이미 사용 중인 깃발 이름입니다.',
      festivalId,
    });
  if (
    constraint === 'IDX_flag_bearers_user_festival' ||
    constraint === 'IDX_flags_group_festival'
  )
    return new ConflictException({
      code: 'BEARER_LIMIT',
      message: '페스티벌당 한 깃발만 맡을 수 있습니다.',
      festivalId,
    });
  return cause;
}

function fail(
  code: string,
  status: number,
  message: string,
  extra?: object,
): never {
  throw new HttpException({ code, message, ...extra }, status);
}

@Injectable()
export class FlagsService {
  constructor(
    private readonly db: DataSource,
    private readonly config: ConfigService,
    @InjectRepository(Flag) private readonly flags: Repository<Flag>,
    @InjectRepository(FlagFollow)
    private readonly follows: Repository<FlagFollow>,
    @InjectRepository(FlagPin) private readonly pins: Repository<FlagPin>,
    @InjectRepository(FlagBearer)
    private readonly bearers: Repository<FlagBearer>,
    @InjectRepository(FlagBearerCode)
    private readonly codes: Repository<FlagBearerCode>,
    @InjectRepository(FlagClaimAttempt)
    private readonly attempts: Repository<FlagClaimAttempt>,
    private readonly claimThrottle: FlagClaimThrottleService,
    @InjectRepository(FlagReport)
    private readonly reports: Repository<FlagReport>,
    @InjectRepository(AdminFestival)
    private readonly festivals: Repository<AdminFestival>,
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly images: ImageStorageService,
    private readonly packSync: FlagPackSyncService,
    private readonly adminAudit: AdminAuditService,
    private readonly socialNotifications: SocialNotificationService,
    private readonly liveActivity: LiveActivityService,
  ) {}

  private codeKey(): Buffer {
    const secret = this.config.get<string>('auth.jwt.refreshSecret');
    if (!secret)
      throw new Error('JWT refresh secret is required for bearer codes');
    // Refresh secret rotation makes existing encrypted codes unreadable; migrate/reissue codes before rotation.
    return createHmac('sha256', secret)
      .update('festicore:flag-bearer-code:v1')
      .digest();
  }

  private hashCode(code: string): string {
    return createHmac('sha256', this.codeKey())
      .update('lookup:')
      .update(code)
      .digest('hex');
  }

  private encryptCode(code: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.codeKey(), iv);
    const encrypted = Buffer.concat([
      cipher.update(code, 'utf8'),
      cipher.final(),
    ]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString(
      'base64',
    );
  }

  private decryptCode(value: string): string {
    const data = Buffer.from(value, 'base64');
    const decipher = createDecipheriv(
      'aes-256-gcm',
      this.codeKey(),
      data.subarray(0, 12),
    );
    decipher.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([
      decipher.update(data.subarray(28)),
      decipher.final(),
    ]).toString('utf8');
  }

  private photoUrl(id: string, size: 'photo' | 'thumbnail'): string {
    return `/api/v1/flags/${encodeURIComponent(id)}/${size}`;
  }

  async uploadPhoto(
    id: string,
    userId: string,
    file: { buffer: Buffer; mimetype: string } | undefined,
  ) {
    const flag = await this.bearerFlag(id, userId);
    this.assertBearerModeOn(flag);
    if (!file?.buffer)
      throw new BadRequestException('photo 파일이 필요합니다.');
    const processed = await prepareFlagPhoto(file.buffer, file.mimetype);
    const saved = await this.images.saveFlagPhoto(id, processed);
    let replaced: { ids: string[]; keys: (string | null)[] };
    try {
      replaced = await this.db.transaction(async (manager) => {
        const group = await this.lockGroup(manager, id);
        if (!group || group.flag.photoKey !== flag.photoKey)
          throw new ConflictException('사진이 동시에 변경됐습니다.');
        this.assertSharedEditor(group, userId);
        await manager.getRepository(Flag).update(groupWhere(group.flag), {
          photoKey: saved.photoKey,
          thumbKey: saved.thumbKey,
        });
        return {
          ids: group.rows.map((row) => row.id),
          keys: group.rows.flatMap((row) => [row.photoKey, row.thumbKey]),
        };
      });
    } catch (error) {
      await Promise.allSettled([
        this.images.delete(saved.photoKey),
        this.images.delete(saved.thumbKey),
      ]);
      throw error;
    }
    await this.releaseImages(replaced.keys);
    await this.packSync.syncMany(replaced.ids);
    return {
      photoUrl: this.photoUrl(id, 'photo'),
      thumbUrl: this.photoUrl(id, 'thumbnail'),
    };
  }

  async readPhoto(id: string, size: 'photo' | 'thumbnail'): Promise<Buffer> {
    const flag = await this.publicFlag(id);
    const festival = await this.festivals.findOne({
      where: { id: flag.festivalId },
    });
    if (flag.hidden || !festival?.published)
      throw new NotFoundException('사진을 찾을 수 없습니다.');
    const key = size === 'photo' ? flag.photoKey : flag.thumbKey;
    if (!key) throw new NotFoundException('사진을 찾을 수 없습니다.');
    return this.images.readFlagPhoto(key);
  }

  /**
   * 묶음 행을 id 순서로 잠그고 다시 읽는다. 행을 더하는 쪽도 기존 행을 먼저 잠그므로
   * 잠금 뒤에 읽은 목록에는 기다리는 동안 추가된 행도 들어온다.
   */
  private async lockGroup(manager: EntityManager, id: string) {
    const flags = manager.getRepository(Flag);
    const target = await flags.findOne({ where: { id } });
    if (!target) return null;
    await flags.find({
      where: groupWhere(target),
      order: { id: 'ASC' },
      lock: { mode: 'pessimistic_write' },
    });
    const rows = await flags.find({
      where: groupWhere(target),
      order: { id: 'ASC' },
    });
    const flag = rows.find((row) => row.id === id);
    return flag ? { flag, rows } : null;
  }

  /**
   * 잠근 묶음의 다른 행에 공통 필드를 반영한다. 같은 행을 한 트랜잭션에서 두 번 고치면
   * PostgreSQL이 FK를 다시 검사하며 소유자 행을 잠가, 사용자 행을 먼저 잠근 묶음 작업과 교착한다.
   */
  private async updateSiblings(
    flags: Repository<Flag>,
    rows: Flag[],
    id: string,
    shared: Record<string, unknown>,
  ) {
    const others = Object.keys(shared).length
      ? rows.map((row) => row.id).filter((other) => other !== id)
      : [];
    if (others.length) await flags.update({ id: In(others) }, shared);
    return others;
  }

  /** 페스티벌이 둘 이상인 묶음의 공통 프로필·사진은 원래 기수만 바꾼다. */
  private assertSharedEditor(
    group: { flag: Flag; rows: Flag[] },
    userId: string,
  ) {
    if (group.rows.length > 1 && group.flag.ownerId !== userId)
      throw new ForbiddenException({
        code: 'FLAG_NOT_OWNER',
        message: '원래 기수만 이름·소개·태그·사진을 바꿀 수 있습니다.',
      });
  }

  /** 묶음은 사진 파일을 함께 쓴다. 어떤 행도 가리키지 않는 키만 지운다. */
  private async releaseImages(keys: (string | null)[]) {
    await Promise.allSettled(
      [...new Set(keys)].map(async (key) => {
        if (
          key &&
          !(await this.flags.exists({
            where: [{ photoKey: key }, { thumbKey: key }],
          }))
        )
          await this.images.delete(key);
      }),
    );
  }

  /** 응답에 붙이는 묶음 정보. publicOnly면 누구나 볼 수 있는 페스티벌만 담는다. */
  private async groupView(flag: Flag, publicOnly = false) {
    const rows =
      flag.groupId && flag.ownerId
        ? await this.flags.find({ where: groupWhere(flag) })
        : [flag];
    const festivals = await this.festivals.find({
      where: { id: In(rows.map((row) => row.festivalId)) },
    });
    const published = new Set(
      festivals.filter((row) => row.published).map((row) => row.id),
    );
    // 공개 응답은 숨김·일시 중지·미발행 행을 목록과 팔로워 수에서 모두 뺀다.
    const visible = publicOnly
      ? rows.filter(
          (row) =>
            published.has(row.festivalId) &&
            row.visibility === 'public' &&
            !row.hidden &&
            !row.ownerPaused,
        )
      : rows;
    let groupFollowerCount = visible[0]?.followerCount ?? 0;
    if (visible.length > 1) {
      const [counted] = await this.db.query<{ count: number }[]>(
        `SELECT COUNT(DISTINCT "userId")::int AS "count" FROM "flag_follows"
         WHERE "flagId" = ANY($1::varchar[])`,
        [visible.map((row) => row.id)],
      );
      groupFollowerCount = counted.count;
    }
    return {
      groupId: flag.groupId ?? flag.id,
      groupFollowerCount,
      festivals: flagFestivals(visible, festivals),
    };
  }

  private async replay(
    manager: EntityManager,
    userId: string,
    key: string,
    operation: string,
    input: unknown,
  ): Promise<Record<string, unknown> | null> {
    await manager.query(
      'SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))',
      [userId, key],
    );
    const row = await manager
      .getRepository(FlagIdempotency)
      .findOne({ where: { userId, key } });
    if (!row || row.expiresAt <= new Date()) return null;
    const hash = createHash('sha256')
      .update(JSON.stringify(input))
      .digest('hex');
    if (row.operation !== operation || row.requestHash !== hash)
      throw new ConflictException({
        code: 'IDEMPOTENCY_CONFLICT',
        message: '같은 키로 다른 요청을 보냈습니다.',
      });
    return row.response;
  }

  private async remember(
    manager: EntityManager,
    userId: string,
    key: string,
    operation: string,
    input: unknown,
    response: Record<string, unknown>,
  ) {
    const rows = manager.getRepository(FlagIdempotency);
    const existing = await rows.findOne({ where: { userId, key } });
    await rows.save(
      rows.create({
        id: existing?.id,
        userId,
        key,
        operation,
        requestHash: createHash('sha256')
          .update(JSON.stringify(input))
          .digest('hex'),
        response,
        expiresAt: new Date(Date.now() + 24 * 3600_000),
      }),
    );
  }

  private async publicFlag(id: string): Promise<Flag> {
    const flag = await this.flags.findOne({
      where: { id, visibility: 'public' },
    });
    const festival = flag
      ? await this.festivals.findOne({ where: { id: flag.festivalId } })
      : null;
    if (!flag || !festival?.published)
      throw new NotFoundException({
        code: 'NOT_FOUND',
        message: '깃발을 찾을 수 없습니다.',
      });
    return flag;
  }

  private async bearerFlag(id: string, userId: string): Promise<Flag> {
    const flag = await this.publicFlag(id);
    const bearer = await this.bearers.findOne({
      where: { flagId: id, userId },
    });
    if (!bearer)
      throw new ForbiddenException({
        code: 'FLAG_NOT_BEARER',
        message: '기수 권한이 없습니다.',
      });
    return flag;
  }

  /**
   * 공개 상세·대표 깃발의 현장 상태. 소유자가 기수 모드를 끈 깃발은 기수가 아닌 사람에게
   * 현장 정보가 없는 예정 상태(존·활동 null, 갱신 시각은 생성 시각)로 가린다.
   */
  private publicStatusView(flag: Flag, bearer: boolean) {
    if (!flag.ownerPaused || bearer) return statusView(flag);
    return {
      flagId: flag.id,
      status: 'scheduled' as const,
      zoneId: null,
      zoneLabel: null,
      activity: null,
      updatedAt: flag.createdAt.toISOString(),
    };
  }

  /** 소유자가 기수 모드를 끈 깃발은 기수 쓰기를 막는다. 공동 기수도 같은 깃발이면 막힌다. */
  private assertBearerModeOn(flag: Flag) {
    if (flag.ownerPaused)
      fail('BEARER_MODE_OFF', 409, '기수 모드가 꺼진 깃발입니다.');
  }

  /**
   * 계정 기수 모드를 저장하고 내가 소유한 깃발의 ownerPaused를 같은 값으로 맞춘다.
   * 값이 바뀐 깃발은 관리자 숨김과 같이 라이브·팩에 반영하고, 팩이 바뀐 축제를 돌려준다.
   */
  private async applyBearerMode(
    manager: EntityManager,
    userId: string,
    off: boolean,
  ): Promise<string[]> {
    await manager
      .getRepository(User)
      .update({ id: userId }, { bearerModeOff: off });
    const flags = manager.getRepository(Flag);
    const changed = (
      await flags.find({
        where: { ownerId: userId },
        order: { id: 'ASC' },
        lock: { mode: 'pessimistic_write' },
      })
    ).filter((flag) => flag.ownerPaused !== off);
    if (!changed.length) return [];
    await flags.update(
      { id: In(changed.map((flag) => flag.id)) },
      { ownerPaused: off },
    );
    for (const festivalId of new Set(changed.map((flag) => flag.festivalId)))
      await this.liveActivity.enqueueFestival(festivalId, manager);
    return this.packSync.syncMany(
      changed.map((flag) => flag.id),
      manager,
    );
  }

  /** 계정 기수 모드를 켜거나 끈다. 공동 기수로만 있는 남의 깃발은 건드리지 않는다. */
  async setBearerMode(userId: string, enabled: boolean) {
    const changed = await this.db.transaction(async (manager) => {
      await this.lockActiveUser(manager, userId);
      return this.applyBearerMode(manager, userId, !enabled);
    });
    if (changed.length) await this.packSync.invalidatePacks(changed);
    return { bearerMode: enabled };
  }

  /** 깃발 프로필. 비공개 계획은 공개 응답에서 가리고 기수 본인 응답에는 그대로 보낸다. */
  private profile(flag: Flag, viewer: 'public' | 'bearer' = 'public') {
    return {
      id: flag.id,
      name: flag.name,
      thumbUrl: flag.thumbKey
        ? this.photoUrl(flag.id, 'thumbnail')
        : flag.thumbUrl,
      photoUrl: flag.photoKey ? this.photoUrl(flag.id, 'photo') : flag.photoUrl,
      tags: flag.tags,
      bio: flag.bio,
      followerCount: flag.followerCount,
      planVisible: flag.planVisible,
      plan: viewer === 'bearer' || flag.planVisible ? flag.plan : [],
      homeZoneId: flag.homeZoneId,
    };
  }

  async detail(id: string, userId?: string) {
    const flag = await this.publicFlag(id);
    const bearer = userId
      ? await this.bearers.exists({ where: { flagId: id, userId } })
      : false;
    if (flag.hidden && !bearer)
      throw new NotFoundException({
        code: 'NOT_FOUND',
        message: '깃발을 찾을 수 없습니다.',
      });
    if (userId && !bearer && (await this.isBlockedFlag(userId, id)))
      throw new NotFoundException({
        code: 'FLAG_BLOCKED',
        message: '차단한 깃발입니다.',
      });
    const follow = userId
      ? await this.follows.exists({ where: { flagId: id, userId } })
      : null;
    // 앱 상세의 "잠금화면에 표시" 토글이 현재 대표 깃발인지 읽는다.
    const pinned = userId
      ? await this.pins.exists({ where: { userId, flagId: id } })
      : null;
    return {
      ...this.profile(flag),
      ...(await this.groupView(flag, true)),
      status: this.publicStatusView(flag, bearer),
      isFollowing: follow,
      isBearer: userId ? bearer : null,
      isPinned: pinned,
      hidden: flag.hidden,
    };
  }

  // 탈퇴도 사용자 행을 먼저 잠근다. JWT 검사 직후 탈퇴가 시작된 요청을 여기서 거른다.
  private async lockActiveUser(manager: EntityManager, userId: string) {
    const rows = await manager.query<{ id: string }[]>(
      `SELECT "id" FROM "users" WHERE "id" = $1 FOR UPDATE`,
      [userId],
    );
    if (!rows.length) throw new UnauthorizedException('탈퇴한 사용자입니다.');
  }

  async follow(id: string, userId: string, key: string) {
    const flag = await this.publicFlag(id);
    if (flag.hidden)
      throw new NotFoundException({
        code: 'NOT_FOUND',
        message: '깃발을 찾을 수 없습니다.',
      });
    return this.db.transaction(async (manager) => {
      await this.lockActiveUser(manager, userId);
      const prior = await this.replay(manager, userId, key, `follow:${id}`, {});
      if (prior) return prior;
      const flags = manager.getRepository(Flag);
      const follows = manager.getRepository(FlagFollow);
      const pins = manager.getRepository(FlagPin);
      const locked = await flags
        .createQueryBuilder('flag')
        .setLock('pessimistic_write')
        .where('flag.id = :id', { id })
        .getOne();
      if (
        !locked ||
        locked.hidden ||
        (await this.isBlockedFlag(userId, id, manager))
      )
        throw new NotFoundException({
          code: 'NOT_FOUND',
          message: '깃발을 찾을 수 없습니다.',
        });
      const existing = await follows.findOne({ where: { flagId: id, userId } });
      if (!existing) {
        if ((await follows.count({ where: { userId } })) >= 100)
          throw new ConflictException({
            code: 'FOLLOW_LIMIT',
            message: '팔로우는 최대 100개입니다.',
          });
        await follows.save(
          follows.create({ flagId: id, festivalId: locked.festivalId, userId }),
        );
        locked.followerCount += 1;
        await flags.save(locked);
        const pin = await pins.findOne({ where: { userId } });
        if (!pin?.flagId) await pins.save(pins.create({ userId, flagId: id }));
        await this.liveActivity.enqueueUser(userId, undefined, manager);
      }
      const response = {
        flagId: id,
        following: true,
        followerCount: locked.followerCount,
      };
      await this.remember(manager, userId, key, `follow:${id}`, {}, response);
      return response;
    });
  }

  async unfollow(id: string, userId: string) {
    await this.publicFlag(id);
    return this.db.transaction(async (manager) => {
      await this.lockActiveUser(manager, userId);
      return this.removeFollow(manager, id, userId);
    });
  }

  /** 팔로우 삭제와 부수효과(followerCount, 대표 깃발 교체, live activity 큐). 호출자가 사용자 행을 잠근 트랜잭션 안에서 쓴다. */
  private async removeFollow(
    manager: EntityManager,
    id: string,
    userId: string,
  ) {
    const flags = manager.getRepository(Flag);
    const follows = manager.getRepository(FlagFollow);
    const pins = manager.getRepository(FlagPin);
    const flag = await flags
      .createQueryBuilder('flag')
      .setLock('pessimistic_write')
      .where('flag.id = :id', { id })
      .getOne();
    if (!flag) throw new NotFoundException({ code: 'NOT_FOUND' });
    const deleted = await follows.delete({ flagId: id, userId });
    if (deleted.affected) {
      flag.followerCount = Math.max(0, flag.followerCount - 1);
      await flags.save(flag);
    }
    const pin = await pins.findOne({ where: { userId } });
    if (pin?.flagId === id) {
      const latest = await follows.findOne({
        where: { userId },
        order: { followedAt: 'DESC' },
      });
      pin.flagId = latest?.flagId ?? null;
      await pins.save(pin);
    }
    if (deleted.affected)
      await this.liveActivity.enqueueUser(userId, undefined, manager);
    return {
      flagId: id,
      following: false,
      followerCount: flag.followerCount,
    };
  }

  /** 내가 차단한 사용자가 기수(flag_bearers) 또는 소유자(flags.ownerId)인 공개 깃발 ID. 내가 기수인 깃발은 뺀다. */
  async blockedFlagIds(
    userId: string,
    manager?: EntityManager,
  ): Promise<string[]> {
    const rows = await this.blockedFlags(userId, manager);
    return rows.map((row) => row.id);
  }

  private blockedFlags(userId: string, manager?: EntityManager) {
    return (manager ?? this.db).query<{ id: string; name: string }[]>(
      `SELECT DISTINCT f."id", f."name" FROM "flags" f
       WHERE f."visibility" = 'public' AND ${FLAG_BLOCKED_FOR_VIEWER}
       ORDER BY f."id"`,
      [userId],
    );
  }

  async blockedList(userId: string) {
    const [flags, crewMembers] = await Promise.all([
      this.blockedFlags(userId),
      this.db.query<{ userId: string; nickname: string }[]>(
        `SELECT "blockedUserId" AS "userId", "nickname" FROM "crew_member_blocks"
         WHERE "userId" = $1 ORDER BY "createdAt" DESC, "blockedUserId"`,
        [userId],
      ),
    ]);
    return {
      flags: flags.map(({ id, name }) => ({ flagId: id, name })),
      crewMembers,
    };
  }

  async unblock(flagId: string, userId: string) {
    await this.db.transaction(async (manager) => {
      await this.lockActiveUser(manager, userId);
      if (!(await this.isBlockedFlag(userId, flagId, manager))) return;
      // Preserve existing bearer-level blocks for other flags and for old data.
      await manager.query(
        `INSERT INTO "flag_block_exceptions" ("userId", "flagId")
         VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [userId, flagId],
      );
    });
  }

  private async isBlockedFlag(
    userId: string,
    flagId: string,
    manager?: EntityManager,
  ): Promise<boolean> {
    const rows = await (manager ?? this.db).query<unknown[]>(
      `SELECT 1 FROM "flags" f WHERE f."id" = $2 AND ${FLAG_BLOCKED_FOR_VIEWER}`,
      [userId, flagId],
    );
    return rows.length > 0;
  }

  /** 깃발의 모든 기수를 차단하고, 그들의 깃발에 대한 내 팔로우를 지운다. */
  async block(id: string, userId: string) {
    const visible = await this.publicFlag(id);
    if (visible.hidden) throw new NotFoundException({ code: 'NOT_FOUND' });
    await this.db.transaction(async (manager) => {
      await this.lockActiveUser(manager, userId);
      const flag = await manager.getRepository(Flag).findOne({ where: { id } });
      const bearerRows = await manager
        .getRepository(FlagBearer)
        .find({ where: { flagId: id } });
      const targets = new Set(bearerRows.map((row) => row.userId));
      if (flag?.ownerId) targets.add(flag.ownerId);
      if (targets.has(userId))
        throw new BadRequestException({
          code: 'CANNOT_BLOCK_SELF',
          message: '내 깃발은 차단할 수 없습니다.',
        });
      // 기수가 모두 탈퇴한 깃발은 차단할 사람이 없다.
      if (!targets.size) throw new NotFoundException({ code: 'NOT_FOUND' });
      await manager
        .createQueryBuilder()
        .insert()
        .into(UserBlock)
        .values(
          [...targets].map((blockedUserId) => ({ userId, blockedUserId })),
        )
        .orIgnore()
        .execute();
      await manager.query(
        'DELETE FROM "flag_block_exceptions" WHERE "userId" = $1 AND "flagId" = $2',
        [userId, id],
      );
      const exceptions = await manager.query<{ flagId: string }[]>(
        'SELECT "flagId" FROM "flag_block_exceptions" WHERE "userId" = $1',
        [userId],
      );
      const targetIds = [...targets];
      const myFlags = new Set(
        (
          await manager.getRepository(FlagBearer).find({ where: { userId } })
        ).map((row) => row.flagId),
      );
      const theirFlags = new Set<string>([
        ...(
          await manager
            .getRepository(FlagBearer)
            .find({ where: { userId: In(targetIds) } })
        ).map((row) => row.flagId),
        ...(
          await manager
            .getRepository(Flag)
            .find({ where: { ownerId: In(targetIds) } })
        ).map((row) => row.id),
      ]);
      for (const flagId of myFlags) theirFlags.delete(flagId);
      for (const { flagId } of exceptions) theirFlags.delete(flagId);
      const followed = await manager.getRepository(FlagFollow).find({
        where: { userId, flagId: In([...theirFlags]) },
      });
      // 깃발 잠금 순서를 고정해 동시 차단 요청의 교착을 피한다.
      for (const flagId of followed.map((row) => row.flagId).sort())
        await this.removeFollow(manager, flagId, userId);
      // 팔로우 없이 대표로 남은 차단 깃발이 있으면 비운다.
      const pins = manager.getRepository(FlagPin);
      const pin = await pins.findOne({ where: { userId } });
      if (pin?.flagId && theirFlags.has(pin.flagId)) {
        pin.flagId = null;
        await pins.save(pin);
        await this.liveActivity.enqueueUser(userId, undefined, manager);
      }
    });
    return { flagId: id, blockedFlagIds: await this.blockedFlagIds(userId) };
  }

  async myFollows(userId: string, festivalId?: string) {
    const all = await this.follows.find({
      where: festivalId ? { userId, festivalId } : { userId },
      order: { followedAt: 'DESC' },
    });
    const blocked = new Set(await this.blockedFlagIds(userId));
    const rows = all.filter((row) => !blocked.has(row.flagId));
    return {
      items: rows.map((row) => ({
        flagId: row.flagId,
        festivalId: row.festivalId,
        followedAt: row.followedAt.toISOString(),
      })),
    };
  }

  async pin(userId: string, input: unknown) {
    if (
      !isRecord(input) ||
      !Object.hasOwn(input, 'flagId') ||
      (input.flagId !== null && typeof input.flagId !== 'string')
    )
      throw new BadRequestException({
        code: 'VALIDATION',
        message: 'flagId 문자열 또는 null이 필요합니다.',
      });
    const flagId = input.flagId;
    return this.db.transaction(async (manager) => {
      await this.lockActiveUser(manager, userId);
      if (flagId && (await this.isBlockedFlag(userId, flagId, manager)))
        throw new NotFoundException({
          code: 'NOT_FOUND',
          message: '깃발을 찾을 수 없습니다.',
        });
      const follows = manager.getRepository(FlagFollow);
      if (flagId && !(await follows.exists({ where: { userId, flagId } })))
        throw new ConflictException({
          code: 'PIN_NOT_FOLLOWING',
          message: '팔로우한 깃발만 핀할 수 있습니다.',
        });
      const pins = manager.getRepository(FlagPin);
      const previous = await pins.findOne({ where: { userId } });
      if ((previous?.flagId ?? null) !== flagId) {
        await pins.save(pins.create({ userId, flagId }));
        await this.liveActivity.enqueueUser(userId, undefined, manager);
      }
      return { pinnedFlagId: flagId };
    });
  }

  /** 내 대표 깃발과 상세. 대표가 없거나 공개 조회할 수 없으면 pinnedFlagId·flag 모두 null이다. */
  async pinnedFlag(userId: string) {
    const none = { pinnedFlagId: null, flag: null };
    const pin = await this.pins.findOne({ where: { userId } });
    if (!pin?.flagId) return none;
    // 라이브 보드처럼 팔로우가 끊긴 대표는 없는 것으로 본다.
    if (!(await this.follows.exists({ where: { userId, flagId: pin.flagId } })))
      return none;
    const flag = await this.flags.findOne({
      where: { id: pin.flagId, visibility: 'public' },
    });
    const festival = flag
      ? await this.festivals.findOne({ where: { id: flag.festivalId } })
      : null;
    if (!flag || !festival?.published) return none;
    const bearer = await this.bearers.exists({
      where: { flagId: flag.id, userId },
    });
    if (flag.hidden && !bearer) return none;
    if (await this.isBlockedFlag(userId, flag.id)) return none;
    return {
      pinnedFlagId: flag.id,
      flag: {
        ...this.profile(flag),
        festivalId: flag.festivalId,
        status: this.publicStatusView(flag, bearer),
        isFollowing: true,
        isBearer: bearer,
        isPinned: true,
        hidden: flag.hidden,
      },
    };
  }

  /** 내가 기수인 깃발 목록. 발행된 축제의 깃발만 최근 등록순으로 돌려준다. */
  async myBearerFlags(userId: string, festivalId?: string) {
    const rows = await this.bearers.find({
      where: festivalId ? { userId, festivalId } : { userId },
      order: { createdAt: 'DESC' },
    });
    if (!rows.length) return { items: [] };
    const flags = await this.flags.find({
      where: { id: In(rows.map((row) => row.flagId)) },
    });
    const festivals = await this.festivals.find({
      where: { id: In([...new Set(flags.map((flag) => flag.festivalId))]) },
    });
    const published = new Set(
      festivals.filter((row) => row.published).map((row) => row.id),
    );
    const flagsById = new Map(flags.map((flag) => [flag.id, flag]));
    const items = rows.flatMap((row) => {
      const flag = flagsById.get(row.flagId);
      return flag && published.has(flag.festivalId) ? [{ row, flag }] : [];
    });
    return {
      items: await Promise.all(
        items.map(async ({ row, flag }) => ({
          flagId: flag.id,
          festivalId: flag.festivalId,
          isOwner: row.isOwner,
          joinedAt: row.createdAt.toISOString(),
          flag: {
            ...this.profile(flag, 'bearer'),
            ...(await this.groupView(flag)),
          },
          status: statusView(flag),
          hidden: flag.hidden,
          ownerPaused: flag.ownerPaused,
        })),
      ),
    };
  }

  async report(id: string, userId: string, input: unknown) {
    const flag = await this.publicFlag(id);
    if (flag.hidden) throw new NotFoundException({ code: 'NOT_FOUND' });
    if (
      !isRecord(input) ||
      !['fake', 'inappropriate', 'other'].includes(input.reason as string) ||
      (input.note !== undefined &&
        (typeof input.note !== 'string' || [...input.note].length > 200))
    )
      throw new BadRequestException({
        code: 'VALIDATION',
        message: '신고 사유가 올바르지 않습니다.',
      });
    return this.db.transaction(async (manager) => {
      await this.lockActiveUser(manager, userId);
      const flags = manager.getRepository(Flag);
      const reports = manager.getRepository(FlagReport);
      const locked = await flags
        .createQueryBuilder('flag')
        .setLock('pessimistic_write')
        .where('flag.id = :id', { id })
        .getOne();
      if (!locked || locked.hidden)
        throw new NotFoundException({ code: 'NOT_FOUND' });
      if (await reports.exists({ where: { flagId: id, userId } }))
        throw new ConflictException({
          code: 'ALREADY_REPORTED',
          message: '이미 신고했습니다.',
        });
      const row = await reports.save(
        reports.create({
          flagId: id,
          userId,
          reason: input.reason as FlagReport['reason'],
          note: (input.note as string | undefined) ?? null,
        }),
      );
      locked.reportCount += 1;
      if (locked.reportCount >= 3) locked.hidden = true;
      await flags.save(locked);
      if (locked.hidden)
        await this.liveActivity.enqueueFestival(locked.festivalId, manager);
      return { reportId: row.id };
    });
  }

  async claim(userId: string, input: unknown, context: FlagClaimContext) {
    if (
      !isRecord(input) ||
      typeof input.code !== 'string' ||
      !/^[A-HJ-NP-Z2-9]{6}$/i.test(input.code) ||
      typeof input.festivalId !== 'string'
    )
      throw new BadRequestException({
        code: 'VALIDATION',
        message: '6자리 코드와 festivalId가 필요합니다.',
      });
    const festival = await this.festivals.findOne({
      where: { id: input.festivalId },
    });
    if (!festival?.published)
      throw new NotFoundException({ code: 'NOT_FOUND' });
    const hash = this.hashCode(input.code.toUpperCase());
    const festivalId = input.festivalId;
    // Serialize the lookup and failure recording across user, device, IP and candidate code.
    // Returning an error value keeps the failed-attempt writes committed before throwing.
    const gate = await this.db.transaction(async (manager) => {
      const lockKeys = [
        `user:${userId}`,
        `device:${context.deviceId.toLowerCase()}`,
        `ip:${context.ip}`,
        `code:${hash}`,
      ]
        .map((value) => `${festivalId}:${value}`)
        .sort();
      for (const key of lockKeys)
        await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          key,
        ]);
      const now = new Date();
      const sharedRetryAfter = await this.claimThrottle.locked(
        festivalId,
        userId,
        hash,
        context,
        now,
        manager,
      );
      if (sharedRetryAfter > 0)
        return { code: 'BEARER_CODE_LOCKED', retryAfter: sharedRetryAfter };
      const attempts = manager.getRepository(FlagClaimAttempt);
      const attempt = await attempts.findOne({ where: { userId } });
      if (attempt?.lockedUntil && attempt.lockedUntil > now)
        return {
          code: 'BEARER_CODE_LOCKED',
          retryAfter: Math.ceil(
            (attempt.lockedUntil.getTime() - now.getTime()) / 1000,
          ),
        };
      const code = await manager.getRepository(FlagBearerCode).findOne({
        where: { codeHash: hash, festivalId },
      });
      if (
        code &&
        code.expiresAt > now &&
        (!code.usedBy || code.usedBy === userId)
      ) {
        await attempts.delete({ userId });
        return null;
      }
      const shared = await this.claimThrottle.failed(
        festivalId,
        userId,
        hash,
        context,
        now,
        manager,
      );
      const within =
        attempt?.firstFailedAt &&
        now.getTime() - attempt.firstFailedAt.getTime() < 10 * 60_000;
      const failures = (within ? attempt.failures : 0) + 1;
      await attempts.save(
        attempts.create({
          userId,
          failures,
          firstFailedAt: within ? attempt.firstFailedAt : now,
          lockedUntil:
            failures >= 3 ? new Date(now.getTime() + 10 * 60_000) : null,
        }),
      );
      return failures >= 3 || shared.retryAfter > 0
        ? {
            code: 'BEARER_CODE_LOCKED',
            retryAfter: Math.max(600, shared.retryAfter),
          }
        : {
            code: 'BEARER_CODE_INVALID',
            remainingAttempts: Math.min(3 - failures, shared.remainingAttempts),
          };
    });
    if (gate?.code === 'BEARER_CODE_LOCKED')
      fail('BEARER_CODE_LOCKED', 423, '코드 입력이 잠겼습니다.', {
        retryAfter: gate.retryAfter,
      });
    if (gate?.code === 'BEARER_CODE_INVALID')
      fail('BEARER_CODE_INVALID', 422, '유효하지 않은 코드입니다.', {
        remainingAttempts: gate.remainingAttempts,
      });
    const now = new Date();
    let modeChanged: string[] = [];
    const claimed = await this.db.transaction(async (manager) => {
      const codes = manager.getRepository(FlagBearerCode);
      const flags = manager.getRepository(Flag);
      const bearers = manager.getRepository(FlagBearer);
      const lockedCode = await codes
        .createQueryBuilder('code')
        .setLock('pessimistic_write')
        .where('code.codeHash = :hash', { hash })
        .getOne();
      if (
        !lockedCode ||
        lockedCode.expiresAt <= now ||
        (lockedCode.usedBy && lockedCode.usedBy !== userId)
      )
        fail('BEARER_CODE_INVALID', 422, '유효하지 않은 코드입니다.');
      let flag = lockedCode.flagId
        ? await flags.findOne({ where: { id: lockedCode.flagId } })
        : null;
      if (
        flag &&
        (await bearers.exists({ where: { flagId: flag.id, userId } }))
      )
        return {
          flagId: flag.id,
          flag: this.profile(flag, 'bearer'),
          isNew: false,
          coBearers: (await bearers.find({ where: { flagId: flag.id } })).map(
            (b) => b.userId,
          ),
        };
      const owned = await flags
        .createQueryBuilder('flag')
        .innerJoin(FlagBearer, 'bearer', 'bearer.flagId = flag.id')
        .where('flag.festivalId = :festivalId AND bearer.userId = :userId', {
          festivalId: lockedCode.festivalId,
          userId,
        })
        .getOne();
      if (owned)
        throw new ConflictException({
          code: 'BEARER_LIMIT',
          message: '페스티벌당 한 깃발만 맡을 수 있습니다.',
        });
      if (!flag) {
        const newId = `flg_${randomBytes(5).toString('hex')}`;
        flag = flags.create({
          id: newId,
          groupId: newId,
          festivalId: lockedCode.festivalId,
          name: `새 깃발 ${randomBytes(3).toString('hex')}`,
          visibility: 'public',
          tags: ['newbie'],
          plan: [],
          planVisible: true,
          followerCount: 0,
          status: 'scheduled',
          activity: null,
          zoneId: null,
          homeZoneId: null,
          photoUrl: null,
          thumbUrl: null,
          bio: null,
          hidden: false,
          reportCount: 0,
          ownerId: userId,
          restartDate: null,
          statusUpdatedAt: null,
          statusUpdatedBy: null,
          statusClientAt: null,
        });
        flag = await flags.save(flag);
        lockedCode.flagId = flag.id;
      } else if (
        (await bearers.count({ where: { flagId: flag.id } })) >=
        MAX_FLAG_BEARERS
      )
        throw new ConflictException({
          code: 'CO_BEARER_FULL',
          message: coBearerFullMessage,
        });
      await bearers.save(
        bearers.create({
          flagId: flag.id,
          festivalId: flag.festivalId,
          userId,
          isOwner: flag.ownerId === userId,
        }),
      );
      lockedCode.usedBy = userId;
      lockedCode.usedAt = now;
      await codes.save(lockedCode);
      // 기수가 되면 계정 기수 모드를 켠다. 내 소유 깃발이 모두 다시 보인다.
      modeChanged = await this.applyBearerMode(manager, userId, false);
      return {
        flagId: flag.id,
        flag: this.profile(flag, 'bearer'),
        isNew: flag.ownerId === userId,
        coBearers: (await bearers.find({ where: { flagId: flag.id } })).map(
          (b) => b.userId,
        ),
      };
    });
    await this.packSync.sync(claimed.flagId);
    if (modeChanged.length) await this.packSync.invalidatePacks(modeChanged);
    return claimed;
  }

  /**
   * 코드 없이 깃발 프로필을 만들고 요청자를 원래 기수로 등록한다(11/10 회의).
   * 코드 레코드는 만들지 않으므로 관리자 코드 목록에는 나오지 않는다.
   */
  async register(userId: string, key: string, input: unknown) {
    if (!isRecord(input) || typeof input.festivalId !== 'string')
      throw new BadRequestException({
        code: 'VALIDATION',
        message: 'festivalId가 필요합니다.',
      });
    const { festivalId, additionalFestivalIds, ...profile } = input;
    const extraIds =
      additionalFestivalIds === undefined
        ? []
        : festivalIdList(additionalFestivalIds, 0, 9);
    if (extraIds.includes(festivalId))
      throw new BadRequestException({
        code: 'VALIDATION',
        message: '같은 페스티벌을 두 번 고를 수 없습니다.',
      });
    if (profile.name === undefined)
      throw new BadRequestException({
        code: 'VALIDATION',
        message: 'name이 필요합니다.',
      });
    const fields = validateProfilePatch(profile);
    const operation = `bearer-register:${festivalId}`;
    try {
      const { response, changed } = await this.db.transaction(
        async (manager) => {
          await this.lockActiveUser(manager, userId);
          const prior = await this.replay(
            manager,
            userId,
            key,
            operation,
            input,
          );
          if (prior) return { response: prior, changed: [] as string[] };
          const festival = await manager
            .getRepository(AdminFestival)
            .findOne({ where: { id: festivalId } });
          if (!festival?.published)
            throw new NotFoundException({
              code: 'NOT_FOUND',
              message: '공개된 페스티벌이 없습니다.',
            });
          this.assertPackReferences(festival, fields);
          const flags = manager.getRepository(Flag);
          const bearers = manager.getRepository(FlagBearer);
          if (await bearers.exists({ where: { userId, festivalId } }))
            throw new ConflictException({
              code: 'BEARER_LIMIT',
              message: '페스티벌당 한 깃발만 맡을 수 있습니다.',
            });
          if (
            await flags.exists({
              where: { festivalId, name: fields.name as string },
            })
          )
            throw new ConflictException({
              code: 'FLAG_NAME_TAKEN',
              message: '이미 사용 중인 깃발 이름입니다.',
            });
          // 등록하면 계정 기수 모드를 켠다. 내 다른 소유 깃발도 다시 보인다.
          const modeChanged = await this.applyBearerMode(
            manager,
            userId,
            false,
          );
          const newId = `flg_${randomBytes(5).toString('hex')}`;
          const flag = await flags.save(
            flags.create({
              id: newId,
              groupId: newId,
              festivalId,
              visibility: 'public',
              tags: ['newbie'],
              bio: null,
              plan: [],
              planVisible: true,
              homeZoneId: null,
              photoUrl: null,
              thumbUrl: null,
              ...fields,
              followerCount: 0,
              status: 'scheduled',
              activity: null,
              zoneId: null,
              hidden: false,
              reportCount: 0,
              ownerId: userId,
              restartDate: null,
              statusUpdatedAt: null,
              statusUpdatedBy: null,
              statusClientAt: null,
            }),
          );
          await bearers.save(
            bearers.create({
              flagId: flag.id,
              festivalId,
              userId,
              isOwner: true,
            }),
          );
          const created = {
            flagId: flag.id,
            flag: this.profile(flag, 'bearer'),
            isNew: true,
            coBearers: [userId],
          };
          await this.remember(manager, userId, key, operation, input, created);
          const siblings = await this.createSiblings(
            manager,
            flag,
            userId,
            extraIds,
          );
          const synced = siblings.length
            ? await this.packSync.syncMany(
                [flag, ...siblings].map((row) => row.id),
                manager,
              )
            : await this.packSync.sync(flag.id, manager);
          return {
            response: created,
            changed: [...new Set([...modeChanged, ...synced])],
          };
        },
      );
      if (changed.length) await this.packSync.invalidatePacks(changed);
      return response;
    } catch (cause) {
      throw uniqueConflict(cause);
    }
  }

  /**
   * source 깃발을 다른 페스티벌에도 만든다. 호출자가 사용자 행을 잠근 트랜잭션 안에서 쓴다.
   * 하나라도 안 되면 던져서 전부 되돌린다. 오류에는 원인 festivalId를 넣는다.
   */
  private async createSiblings(
    manager: EntityManager,
    source: Flag,
    userId: string,
    festivalIds: string[],
    hidden = source.hidden,
  ): Promise<Flag[]> {
    const flags = manager.getRepository(Flag);
    const bearers = manager.getRepository(FlagBearer);
    const created: Flag[] = [];
    // 동시 요청끼리 고유 인덱스에서 교착하지 않게 순서를 고정한다.
    for (const festivalId of [...festivalIds].sort()) {
      const festival = await manager
        .getRepository(AdminFestival)
        .findOne({ where: { id: festivalId } });
      if (!festival?.published || festival.published.flagsEnabled === false)
        fail('NOT_FOUND', 404, '공개된 페스티벌이 없습니다.', { festivalId });
      if (festivalEnded(festival))
        fail('FESTIVAL_ENDED', 410, '종료된 페스티벌입니다.', { festivalId });
      if (await bearers.exists({ where: { userId, festivalId } }))
        fail('BEARER_LIMIT', 409, '페스티벌당 한 깃발만 맡을 수 있습니다.', {
          festivalId,
        });
      if (await flags.exists({ where: { festivalId, name: source.name } }))
        fail('FLAG_NAME_TAKEN', 409, '이미 사용 중인 깃발 이름입니다.', {
          festivalId,
        });
      try {
        const flag = await flags.save(
          flags.create({
            id: `flg_${randomBytes(5).toString('hex')}`,
            groupId: source.groupId,
            festivalId,
            name: source.name,
            bio: source.bio,
            tags: source.tags,
            photoUrl: source.photoUrl,
            thumbUrl: source.thumbUrl,
            photoKey: source.photoKey,
            thumbKey: source.thumbKey,
            visibility: 'public',
            planVisible: source.planVisible,
            plan: [],
            homeZoneId: null,
            zoneId: null,
            zoneLabel: null,
            activity: null,
            status: 'scheduled',
            followerCount: 0,
            reportCount: 0,
            hidden,
            ownerPaused: source.ownerPaused,
            ownerId: userId,
            restartDate: null,
            statusUpdatedAt: null,
            statusUpdatedBy: null,
            statusClientAt: null,
          }),
        );
        await bearers.save(
          bearers.create({
            flagId: flag.id,
            festivalId,
            userId,
            isOwner: true,
          }),
        );
        created.push(flag);
      } catch (cause) {
        throw uniqueConflict(cause, festivalId);
      }
    }
    return created;
  }

  /** 묶음을 잠그고 요청자가 원래 기수인지 확인한다. */
  private async ownedGroup(manager: EntityManager, id: string, userId: string) {
    const group = await this.lockGroup(manager, id);
    if (!group)
      throw new NotFoundException({
        code: 'NOT_FOUND',
        message: '깃발을 찾을 수 없습니다.',
      });
    if (
      !(await manager
        .getRepository(FlagBearer)
        .exists({ where: { flagId: id, userId } }))
    )
      throw new ForbiddenException({
        code: 'FLAG_NOT_BEARER',
        message: '기수 권한이 없습니다.',
      });
    if (group.flag.ownerId !== userId)
      throw new ForbiddenException({
        code: 'FLAG_NOT_OWNER',
        message: '원래 기수만 페스티벌을 바꿀 수 있습니다.',
      });
    return group;
  }

  /** 원래 기수가 깃발 하나를 다른 페스티벌들에도 참여시킨다. */
  async addFestivals(id: string, userId: string, key: string, input: unknown) {
    if (
      !isRecord(input) ||
      Object.keys(input).some((field) => field !== 'festivalIds')
    )
      throw new BadRequestException({
        code: 'VALIDATION',
        message: 'festivalIds만 보내야 합니다.',
      });
    const festivalIds = festivalIdList(input.festivalIds, 1, 10);
    const operation = `bearer-add-festivals:${id}`;
    try {
      const { response, changed } = await this.db.transaction(
        async (manager) => {
          await this.lockActiveUser(manager, userId);
          const prior = await this.replay(
            manager,
            userId,
            key,
            operation,
            input,
          );
          if (prior) return { response: prior, changed: [] as string[] };
          const { flag, rows } = await this.ownedGroup(manager, id, userId);
          this.assertBearerModeOn(flag);
          const created = await this.createSiblings(
            manager,
            flag,
            userId,
            festivalIds,
            rows.some((row) => row.hidden),
          );
          const all = [...rows, ...created];
          const festivals = await manager
            .getRepository(AdminFestival)
            .find({ where: { id: In(all.map((row) => row.festivalId)) } });
          const result = {
            groupId: flag.groupId,
            festivals: flagFestivals(all, festivals),
          };
          await this.remember(manager, userId, key, operation, input, result);
          return {
            response: result,
            changed: await this.packSync.syncMany(
              created.map((row) => row.id),
              manager,
            ),
          };
        },
      );
      if (changed.length) await this.packSync.invalidatePacks(changed);
      return response;
    } catch (cause) {
      throw uniqueConflict(cause);
    }
  }

  /** 원래 기수가 묶음에서 페스티벌 하나를 뺀다. 마지막 하나는 깃발 삭제로만 지운다. */
  async removeFestival(id: string, userId: string, festivalId: string) {
    const { changed, keys } = await this.db.transaction(async (manager) => {
      await this.lockActiveUser(manager, userId);
      const { rows } = await this.ownedGroup(manager, id, userId);
      const target = rows.find((row) => row.festivalId === festivalId);
      if (!target)
        throw new NotFoundException({
          code: 'NOT_FOUND',
          message: '깃발이 참여하지 않는 페스티벌입니다.',
        });
      if (rows.length === 1)
        fail(
          'LAST_FLAG_FESTIVAL',
          409,
          '마지막 페스티벌은 뺄 수 없습니다. 깃발 삭제를 사용해 주세요.',
        );
      // 뺐다가 다시 넣어 숨김과 신고 기록을 지우지 못하게 한다.
      if (target.hidden)
        fail('FLAG_HIDDEN', 409, '숨겨진 페스티벌은 뺄 수 없습니다.');
      return this.removeRows(manager, [target]);
    });
    await this.packSync.invalidatePacks(changed);
    await this.releaseImages(keys);
  }

  /**
   * 깃발 행과 딸린 데이터를 지운다. 팩 동기화는 깃발 행이 없으면 건너뛰므로,
   * 먼저 비공개로 바꿔 발행 팩에서 뺀 뒤 행을 지운다.
   */
  private async removeRows(manager: EntityManager, rows: Flag[]) {
    const flags = manager.getRepository(Flag);
    const sorted = [...rows].sort((a, b) =>
      a.festivalId.localeCompare(b.festivalId),
    );
    const ids = sorted.map((row) => row.id);
    await flags.update({ id: In(ids) }, { visibility: 'private' });
    const changed = await this.packSync.syncMany(ids, manager);
    for (const { id, festivalId } of sorted) {
      // 초대 코드는 이 깃발에만 쓰인다. flagId만 비우면 새 깃발을 만드는 코드로 바뀌므로 지운다.
      await manager.getRepository(FlagBearerCode).delete({ flagId: id });
      await manager
        .getRepository(FlagPin)
        .update({ flagId: id }, { flagId: null });
      await manager.getRepository(FlagFollow).delete({ flagId: id });
      await manager.getRepository(FlagReport).delete({ flagId: id });
      await manager.getRepository(FlagStatusEvent).delete({ flagId: id });
      await manager.getRepository(FlagBearer).delete({ flagId: id });
      await flags.delete({ id });
      await this.liveActivity.enqueueFestival(festivalId, manager);
    }
    return {
      changed,
      keys: sorted.flatMap((row) => [row.photoKey, row.thumbKey]),
    };
  }

  /**
   * 원래 기수가 깃발을 다른 발행 축제로 옮긴다. flagId·이름·소개·태그·사진·팔로워는 유지하고,
   * 이전 축제에 묶인 계획·홈 존·현장 상태는 초기화한다. 공동 기수가 있으면 거절한다.
   */
  async transferFestival(
    id: string,
    userId: string,
    key: string,
    input: unknown,
  ) {
    if (
      !isRecord(input) ||
      Object.keys(input).some(
        (field) => field !== 'fromFestivalId' && field !== 'toFestivalId',
      ) ||
      typeof input.fromFestivalId !== 'string' ||
      typeof input.toFestivalId !== 'string' ||
      !input.fromFestivalId ||
      !input.toFestivalId
    )
      throw new BadRequestException({
        code: 'VALIDATION',
        message: 'fromFestivalId와 toFestivalId만 문자열로 보내야 합니다.',
      });
    const { fromFestivalId, toFestivalId } = input as {
      fromFestivalId: string;
      toFestivalId: string;
    };
    if (fromFestivalId === toFestivalId)
      throw new BadRequestException({
        code: 'VALIDATION',
        message: '현재 축제와 다른 축제를 골라 주세요.',
      });
    const operation = `festival-transfer:${id}`;
    try {
      const { response, changed } = await this.db.transaction(
        async (manager) => {
          await this.lockActiveUser(manager, userId);
          const prior = await this.replay(
            manager,
            userId,
            key,
            operation,
            input,
          );
          if (prior) return { response: prior, changed: [] as string[] };
          const flags = manager.getRepository(Flag);
          const bearers = manager.getRepository(FlagBearer);
          const festivals = manager.getRepository(AdminFestival);
          const flag = await flags.findOne({
            where: { id, visibility: 'public' },
            lock: { mode: 'pessimistic_write' },
          });
          const source = flag
            ? await festivals.findOne({ where: { id: flag.festivalId } })
            : null;
          if (!flag || !source?.published)
            throw new NotFoundException({
              code: 'NOT_FOUND',
              message: '깃발을 찾을 수 없습니다.',
            });
          const flagBearers = await bearers.find({ where: { flagId: id } });
          if (!flagBearers.some((bearer) => bearer.userId === userId))
            throw new ForbiddenException({
              code: 'FLAG_NOT_BEARER',
              message: '기수 권한이 없습니다.',
            });
          if (flag.ownerId !== userId)
            throw new ForbiddenException({
              code: 'FLAG_NOT_OWNER',
              message: '원래 기수만 축제를 옮길 수 있습니다.',
            });
          this.assertBearerModeOn(flag);
          if (flag.festivalId !== fromFestivalId)
            fail(
              'FESTIVAL_MISMATCH',
              409,
              '깃발의 현재 축제가 요청과 다릅니다.',
            );
          if (flagBearers.length > 1)
            fail(
              'FLAG_HAS_CO_BEARERS',
              409,
              '공동 기수가 있는 깃발은 축제를 옮길 수 없습니다.',
            );
          const target = await festivals.findOne({
            where: { id: toFestivalId },
          });
          if (!target?.published)
            throw new NotFoundException({
              code: 'NOT_FOUND',
              message: '공개된 페스티벌이 없습니다.',
            });
          if (
            await bearers.exists({
              where: { userId, festivalId: toFestivalId },
            })
          )
            throw new ConflictException({
              code: 'BEARER_LIMIT',
              message: '페스티벌당 한 깃발만 맡을 수 있습니다.',
            });
          if (
            await flags.exists({
              where: { festivalId: toFestivalId, name: flag.name },
            })
          )
            throw new ConflictException({
              code: 'FLAG_NAME_TAKEN',
              message: '이미 사용 중인 깃발 이름입니다.',
            });
          await flags.update(
            { id },
            {
              festivalId: toFestivalId,
              plan: [],
              homeZoneId: null,
              status: 'scheduled',
              zoneId: null,
              zoneLabel: null,
              activity: null,
              statusUpdatedAt: null,
              statusUpdatedBy: null,
              statusClientAt: null,
            },
          );
          await bearers.update({ flagId: id }, { festivalId: toFestivalId });
          await manager
            .getRepository(FlagFollow)
            .update({ flagId: id }, { festivalId: toFestivalId });
          const codes = manager.getRepository(FlagBearerCode);
          const unused = (await codes.find({ where: { flagId: id } }))
            .filter((code) => !code.usedBy)
            .map((code) => code.codeHash);
          if (unused.length)
            await codes.update(
              { codeHash: In(unused) },
              { festivalId: toFestivalId },
            );
          const moved = await flags.findOne({ where: { id } });
          const result = {
            flagId: id,
            previousFestivalId: fromFestivalId,
            festivalId: toFestivalId,
            flag: this.profile(moved as Flag, 'bearer'),
          };
          await this.remember(manager, userId, key, operation, input, result);
          await this.liveActivity.enqueueFestival(fromFestivalId, manager);
          await this.liveActivity.enqueueFestival(toFestivalId, manager);
          const synced = await this.packSync.sync(id, manager, fromFestivalId);
          return { response: result, changed: synced };
        },
      );
      if (changed.length) await this.packSync.invalidatePacks(changed);
      return response;
    } catch (cause) {
      throw uniqueConflict(cause);
    }
  }

  async bearerView(id: string, userId: string) {
    const flag = await this.bearerFlag(id, userId);
    const bearers = await this.bearers.find({ where: { flagId: id } });
    const userIds = new Set(bearers.map((b) => b.userId));
    if (flag.statusUpdatedBy) userIds.add(flag.statusUpdatedBy);
    const users = await this.users.findByIds([...userIds]);
    const names = new Map(users.map((user) => [user.id, user.nickname]));
    // 재시작 제한과 같은 KST 날짜 기준
    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Seoul',
    }).format(new Date());
    return {
      flag: this.profile(flag, 'bearer'),
      ...(await this.groupView(flag)),
      lastPlace: await this.lastPlace(flag, today),
      status: bearerStatusView(
        flag,
        flag.statusUpdatedBy ? names.get(flag.statusUpdatedBy) : undefined,
      ),
      planVisible: flag.planVisible,
      followerCount: flag.followerCount,
      coBearers: bearers.map((b) => ({
        userId: b.userId,
        nickname: names.get(b.userId) ?? '',
      })),
      hidden: flag.hidden,
      reportCount: flag.reportCount,
      restartUsedToday: flag.restartDate === today,
    };
  }

  /** 종료하면 깃발의 위치는 비워지므로 오늘 남긴 이력에서 마지막 위치를 찾는다. */
  private async lastPlace(flag: Flag, today: string) {
    if (flag.status !== 'ended') return null;
    const createdAt = MoreThanOrEqual(new Date(`${today}T00:00:00+09:00`));
    const event = await this.db.getRepository(FlagStatusEvent).findOne({
      where: [
        { flagId: flag.id, createdAt, zoneId: Not(IsNull()) },
        { flagId: flag.id, createdAt, zoneLabel: Not(IsNull()) },
      ],
      order: { createdAt: 'DESC' },
    });
    return event ? { zoneId: event.zoneId, zoneLabel: event.zoneLabel } : null;
  }

  /** 이름 고유 인덱스에 걸린 동시 요청도 409로 돌려준다. */
  private async inNameTransaction<T>(
    work: (manager: EntityManager) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.db.transaction(work);
    } catch (cause) {
      throw uniqueConflict(cause);
    }
  }

  private async assertNameFree(
    manager: EntityManager,
    rows: Flag[],
    name: string,
  ) {
    for (const row of rows)
      if (
        await manager.getRepository(Flag).exists({
          where: { festivalId: row.festivalId, name, id: Not(row.id) },
        })
      )
        throw new ConflictException({
          code: 'FLAG_NAME_TAKEN',
          message: '이미 사용 중인 깃발 이름입니다.',
          festivalId: row.festivalId,
        });
  }

  async patch(id: string, userId: string, input: unknown) {
    const flag = await this.bearerFlag(id, userId);
    this.assertBearerModeOn(flag);
    const patch = validateProfilePatch(input);
    const festival = await this.festivals.findOne({
      where: { id: flag.festivalId },
    });
    if (!festival?.published)
      throw new NotFoundException({
        code: 'NOT_FOUND',
        message: '공개된 페스티벌이 없습니다.',
      });
    const pack = festival.published;
    if (
      patch.homeZoneId !== undefined &&
      patch.homeZoneId !== null &&
      !hasFestivalZone(pack, patch.homeZoneId)
    )
      fail('ZONE_NOT_FOUND', 404, '존을 찾을 수 없습니다.');
    const sets = Array.isArray(pack.sets) ? pack.sets : [];
    if (
      patch.plan !== undefined &&
      !(patch.plan as string[]).every((id) =>
        sets.some((set: unknown) => isRecord(set) && set.id === id),
      )
    )
      throw new BadRequestException({
        code: 'VALIDATION',
        message: 'plan에 없는 셋이 포함되었습니다.',
      });
    const ids = await this.inNameTransaction(async (manager) => {
      const group = await this.lockGroup(manager, id);
      if (!group)
        throw new NotFoundException({
          code: 'NOT_FOUND',
          message: '깃발을 찾을 수 없습니다.',
        });
      const flags = manager.getRepository(Flag);
      const shared = sharedFields(patch);
      if (Object.keys(shared).length) this.assertSharedEditor(group, userId);
      if (patch.name && patch.name !== group.flag.name)
        await this.assertNameFree(manager, group.rows, patch.name as string);
      if (Object.keys(patch).length) {
        await flags.update({ id }, patch);
        await this.updateSiblings(flags, group.rows, id, shared);
      }
      return group.rows.map((row) => row.id);
    });
    await this.packSync.syncMany(ids);
    const current = await this.bearerFlag(id, userId);
    return this.profile(current, 'bearer');
  }

  async status(id: string, userId: string, key: string, input: unknown) {
    await this.bearerFlag(id, userId);
    return this.db.transaction(async (manager) => {
      const prior = await this.replay(
        manager,
        userId,
        key,
        `status:${id}`,
        input,
      );
      if (prior) return prior;
      const flags = manager.getRepository(Flag);
      const flag = await flags
        .createQueryBuilder('flag')
        .setLock('pessimistic_write')
        .where('flag.id = :id', { id })
        .getOne();
      if (!flag) throw new NotFoundException({ code: 'NOT_FOUND' });
      this.assertBearerModeOn(flag);
      if (repeatsAppliedStatus(flag, input)) {
        const author = flag.statusUpdatedBy
          ? await manager
              .getRepository(User)
              .findOne({ where: { id: flag.statusUpdatedBy } })
          : null;
        const repeated = bearerStatusView(flag, author?.nickname);
        await this.remember(
          manager,
          userId,
          key,
          `status:${id}`,
          input,
          repeated,
        );
        return repeated;
      }
      const next = nextStatus(flag, input);
      if (next.zoneId) {
        const festival = await manager
          .getRepository(AdminFestival)
          .findOne({ where: { id: flag.festivalId } });
        if (!hasFestivalZone(festival?.published, next.zoneId))
          fail('ZONE_NOT_FOUND', 404, '존을 찾을 수 없습니다.');
      }
      const since = new Date(Date.now() - 60_000);
      if (
        (await manager
          .getRepository(FlagStatusEvent)
          .createQueryBuilder('event')
          .where('event.flagId = :id AND event.createdAt >= :since', {
            id,
            since,
          })
          .getCount()) >= 12
      )
        throw new HttpException(
          {
            code: 'RATE_LIMITED',
            message: '분당 12회까지 업데이트할 수 있습니다.',
          },
          429,
        );
      Object.assign(flag, next, {
        statusUpdatedAt: new Date(),
        statusUpdatedBy: userId,
      });
      await flags.save(flag);
      await manager.getRepository(FlagStatusEvent).save({
        flagId: id,
        userId,
        status: flag.status,
        zoneId: flag.zoneId,
        zoneLabel: flag.zoneLabel,
        activity: flag.activity,
      });
      await this.socialNotifications.enqueueFlagStatus(manager, flag, userId);
      await this.liveActivity.enqueueFestival(flag.festivalId, manager);
      const author = await manager
        .getRepository(User)
        .findOne({ where: { id: userId } });
      const response = bearerStatusView(flag, author?.nickname);
      await this.remember(
        manager,
        userId,
        key,
        `status:${id}`,
        input,
        response,
      );
      return response;
    });
  }

  async forceStatus(
    id: string,
    actor: string | null,
    input: unknown,
  ): Promise<ReturnType<typeof statusView>> {
    const next = forcedStatus(input);
    return this.db.transaction(async (manager) => {
      const flags = manager.getRepository(Flag);
      const flag = await flags
        .createQueryBuilder('flag')
        .setLock('pessimistic_write')
        .where('flag.id = :id', { id })
        .getOne();
      if (!flag) throw new NotFoundException({ code: 'NOT_FOUND' });
      if (next.zoneId) {
        const festival = await manager.getRepository(AdminFestival).findOne({
          where: { id: flag.festivalId },
        });
        if (!hasFestivalZone(festival?.published, next.zoneId)) {
          fail('ZONE_NOT_FOUND', 404, '존을 찾을 수 없습니다.');
        }
      }
      const before = statusView(flag);
      // 관리자 변경보다 먼저 누른 기수 변경은 오래된 변경으로 막는다. 기준값은 낮추지 않는다.
      const forcedAt = new Date();
      Object.assign(flag, next, {
        statusUpdatedAt: forcedAt,
        statusUpdatedBy: null,
        statusClientAt: new Date(
          Math.max(forcedAt.getTime(), flag.statusClientAt?.getTime() ?? 0),
        ),
      });
      await flags.save(flag);
      await manager.getRepository(FlagStatusEvent).save({
        flagId: id,
        userId: null,
        status: flag.status,
        zoneId: flag.zoneId,
        zoneLabel: flag.zoneLabel,
        activity: flag.activity,
      });
      const after = statusView(flag);
      await this.adminAudit.record(manager, {
        actor,
        action: 'flag.force-status',
        target: `flag:${id}`,
        before,
        after,
      });
      await this.liveActivity.enqueueFestival(flag.festivalId, manager);
      return after;
    });
  }

  async invite(id: string, userId: string) {
    const flag = await this.bearerFlag(id, userId);
    if (flag.ownerId !== userId)
      throw new ForbiddenException({
        code: 'FLAG_NOT_OWNER',
        message: '원래 기수만 초대할 수 있습니다.',
      });
    this.assertBearerModeOn(flag);
    if (
      (await this.bearers.count({ where: { flagId: id } })) >= MAX_FLAG_BEARERS
    )
      throw new ConflictException({
        code: 'CO_BEARER_FULL',
        message: coBearerFullMessage,
      });
    const code = newCode();
    const expiresAt = new Date(Date.now() + 24 * 3600_000);
    await this.codes.save(
      this.codes.create({
        codeHash: this.hashCode(code),
        codeCiphertext: this.encryptCode(code),
        festivalId: flag.festivalId,
        flagId: id,
        label: null,
        expiresAt,
        usedBy: null,
        usedAt: null,
      }),
    );
    return { code, expiresAt: expiresAt.toISOString() };
  }

  async removeBearer(id: string, actorId: string, targetId: string) {
    await this.publicFlag(id);
    await this.db.transaction(async (manager) => {
      const flag = await manager.getRepository(Flag).findOne({
        where: { id, visibility: 'public' },
        lock: { mode: 'pessimistic_write' },
      });
      if (!flag)
        throw new NotFoundException({
          code: 'NOT_FOUND',
          message: '깃발을 찾을 수 없습니다.',
        });
      const bearers = manager.getRepository(FlagBearer);
      if (!(await bearers.exists({ where: { flagId: id, userId: actorId } })))
        throw new ForbiddenException({
          code: 'FLAG_NOT_BEARER',
          message: '기수 권한이 없습니다.',
        });
      if (actorId !== targetId && flag.ownerId !== actorId)
        throw new ForbiddenException({
          code: 'FLAG_NOT_OWNER',
          message: '원래 기수만 제거할 수 있습니다.',
        });
      if (targetId === flag.ownerId)
        throw new ConflictException({
          code: 'FLAG_OWNER_REQUIRED',
          message: '원래 기수는 제거할 수 없습니다.',
        });
      this.assertBearerModeOn(flag);
      await bearers.delete({ flagId: id, userId: targetId });
    });
  }

  /**
   * 원래 기수가 자기 깃발을 참여 중인 모든 페스티벌에서 지운다.
   * ownerId가 없으면(소유자 탈퇴) 가장 먼저 등록한 기수를 원래 기수로 본다.
   */
  async deleteFlag(id: string, userId: string) {
    const { changed, keys } = await this.db.transaction(async (manager) => {
      await this.lockActiveUser(manager, userId);
      const group = await this.lockGroup(manager, id);
      if (!group)
        throw new NotFoundException({
          code: 'NOT_FOUND',
          message: '깃발을 찾을 수 없습니다.',
        });
      const bearers = manager.getRepository(FlagBearer);
      if (!(await bearers.exists({ where: { flagId: id, userId } })))
        throw new ForbiddenException({
          code: 'FLAG_NOT_BEARER',
          message: '기수 권한이 없습니다.',
        });
      const ownerId =
        group.flag.ownerId ??
        (
          await bearers.findOne({
            where: { flagId: id },
            order: { createdAt: 'ASC' },
          })
        )?.userId;
      if (ownerId !== userId)
        throw new ForbiddenException({
          code: 'FLAG_NOT_OWNER',
          message: '원래 기수만 깃발을 지울 수 있습니다.',
        });
      return this.removeRows(manager, group.rows);
    });
    await this.packSync.invalidatePacks(changed);
    await this.releaseImages(keys);
    return { flagId: id, deleted: true };
  }

  async createCodes(festivalId: string, input: unknown, actor: string) {
    if (
      !isRecord(input) ||
      !Number.isInteger(input.count) ||
      (input.count as number) < 1 ||
      (input.count as number) > 100 ||
      (input.label !== undefined &&
        (typeof input.label !== 'string' || input.label.length > 100))
    )
      throw new BadRequestException({
        code: 'VALIDATION',
        message: 'count는 1..100이어야 합니다.',
      });
    if (!(await this.festivals.exists({ where: { id: festivalId } })))
      throw new NotFoundException({ code: 'NOT_FOUND' });
    const expiresAt = new Date(Date.now() + 30 * 86_400_000);
    const label = typeof input.label === 'string' ? input.label : null;
    return this.db.transaction(async (manager) => {
      const codes = manager.getRepository(FlagBearerCode);
      const result: { code: string; expiresAt: string }[] = [];
      for (let i = 0; i < (input.count as number); i++) {
        const code = newCode();
        await codes.save(
          codes.create({
            codeHash: this.hashCode(code),
            codeCiphertext: this.encryptCode(code),
            festivalId,
            flagId: null,
            label,
            expiresAt,
            usedBy: null,
            usedAt: null,
          }),
        );
        result.push({ code, expiresAt: expiresAt.toISOString() });
      }
      await this.adminAudit.record(manager, {
        actor,
        action: 'flag.bearer-codes.created',
        target: `festival:${festivalId}`,
        before: null,
        after: {
          count: result.length,
          label,
          expiresAt: expiresAt.toISOString(),
        },
      });
      return { codes: result };
    });
  }

  async listCodes(festivalId: string) {
    const rows = await this.codes.find({ where: { festivalId } });
    return {
      items: rows.map((row) => ({
        code: this.decryptCode(row.codeCiphertext),
        label: row.label,
        status: row.usedBy
          ? 'used'
          : row.expiresAt <= new Date()
            ? 'expired'
            : 'unused',
        usedBy: row.usedBy,
        flagId: row.flagId,
      })),
    };
  }

  async reported(festivalId?: string, minReports = 3) {
    if (!Number.isInteger(minReports) || minReports < 1)
      throw new BadRequestException({ code: 'VALIDATION' });
    const rows = await this.flags
      .createQueryBuilder('flag')
      .where('flag.reportCount >= :minReports', { minReports })
      .andWhere(festivalId ? 'flag.festivalId = :festivalId' : '1=1', {
        festivalId,
      })
      .getMany();
    return {
      items: await Promise.all(
        rows.map(async (flag) => ({
          flag: this.profile(flag),
          hidden: flag.hidden,
          reports: (
            await this.reports.find({ where: { flagId: flag.id } })
          ).map((row) => ({
            reason: row.reason,
            note: row.note,
            at: row.createdAt.toISOString(),
          })),
        })),
      ),
    };
  }

  /** 기수(flag_bearers·소유자)가 차단당한 깃발별 차단 사용자 수. 차단한 사람의 식별 정보는 내보내지 않는다. */
  async blocked(minBlocks = 1) {
    if (!Number.isInteger(minBlocks) || minBlocks < 1)
      throw new BadRequestException({ code: 'VALIDATION' });
    const rows = await this.db.query<
      {
        id: string;
        name: string;
        festivalId: string;
        hidden: boolean;
        blockCount: number;
        latestAt: Date | string;
      }[]
    >(
      `SELECT f."id", f."name", f."festivalId", f."hidden",
              COUNT(DISTINCT ub."userId")::int AS "blockCount",
              MAX(ub."createdAt") AS "latestAt"
       FROM "flags" f
       JOIN "user_blocks" ub
         ON ub."blockedUserId" = f."ownerId"
         OR EXISTS (SELECT 1 FROM "flag_bearers" fb
                    WHERE fb."flagId" = f."id" AND fb."userId" = ub."blockedUserId")
       GROUP BY f."id"
       HAVING COUNT(DISTINCT ub."userId") >= $1
       ORDER BY "latestAt" DESC, f."id" ASC`,
      [minBlocks],
    );
    return {
      items: rows.map((row) => ({
        flag: {
          id: row.id,
          name: row.name,
          festivalId: row.festivalId,
          hidden: row.hidden,
        },
        blockCount: row.blockCount,
        latestAt: new Date(row.latestAt).toISOString(),
      })),
    };
  }

  async setHidden(id: string, hidden: boolean, actor: string) {
    const changedFestivals = await this.db.transaction(async (manager) => {
      const repo = manager.getRepository(Flag);
      const flag = await repo.findOne({
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!flag) throw new NotFoundException({ code: 'NOT_FOUND' });
      const before = { hidden: flag.hidden };
      flag.hidden = hidden;
      await repo.save(flag);
      if (before.hidden !== hidden)
        await this.liveActivity.enqueueFestival(flag.festivalId, manager);
      await this.adminAudit.record(manager, {
        actor,
        action: hidden ? 'flag.hidden' : 'flag.unhidden',
        target: `flag:${id}`,
        before,
        after: { hidden },
      });
      return this.packSync.sync(id, manager);
    });
    if (changedFestivals.length)
      await this.packSync.invalidatePacks(changedFestivals);
    return { flagId: id, hidden };
  }

  async adminFlags(festivalId: string) {
    const flags = await this.flags.find({
      where: { festivalId },
      order: { name: 'ASC' },
    });
    return {
      items: flags.map((flag) => this.adminFlagView(flag)),
    };
  }

  /** 관리자 화면용 깃발. 계획 비공개여도 전체 계획을 보여 준다. */
  private adminFlagView(flag: Flag) {
    return {
      ...this.profile(flag),
      plan: flag.plan,
      visibility: flag.visibility,
      hidden: flag.hidden,
      reportCount: flag.reportCount,
      status: statusView(flag),
    };
  }

  /** 홈 존과 계획 셋이 축제 팩(발행본 우선, 없으면 초안)에 있는지 확인한다. */
  private assertPackReferences(
    festival: AdminFestival,
    patch: Record<string, unknown>,
  ) {
    const pack = festival.published ?? festival.draft;
    const sets = Array.isArray(pack?.sets) ? pack.sets : [];
    if (
      typeof patch.homeZoneId === 'string' &&
      !hasFestivalZone(pack, patch.homeZoneId)
    )
      fail('ZONE_NOT_FOUND', 404, '존을 찾을 수 없습니다.');
    if (
      Array.isArray(patch.plan) &&
      !patch.plan.every((id) =>
        sets.some((set) => isRecord(set) && set.id === id),
      )
    )
      throw new BadRequestException({
        code: 'VALIDATION',
        message: 'plan에 없는 셋이 포함되었습니다.',
      });
  }

  /** 관리자가 축제에 기수 없는 깃발을 만든다. 현장 상태는 예정으로 시작한다. */
  async adminCreate(festivalId: string, input: unknown, actor: string) {
    const fields = validateAdminFlagInput(input, 'create');
    const { flag, changed } = await this.db.transaction(async (manager) => {
      const festival = await manager.getRepository(AdminFestival).findOne({
        where: { id: festivalId },
      });
      if (!festival)
        throw new NotFoundException({
          code: 'NOT_FOUND',
          message: '축제를 찾을 수 없습니다.',
        });
      this.assertPackReferences(festival, fields);
      const flags = manager.getRepository(Flag);
      if (
        await flags.exists({
          where: { festivalId, name: fields.name as string },
        })
      )
        throw new ConflictException({
          code: 'FLAG_NAME_TAKEN',
          message: '이미 사용 중인 깃발 이름입니다.',
        });
      const newId = `flg_${randomBytes(5).toString('hex')}`;
      const created = await flags.save(
        flags.create({
          id: newId,
          groupId: newId,
          festivalId,
          visibility: 'public',
          bio: null,
          plan: [],
          planVisible: true,
          homeZoneId: null,
          photoUrl: null,
          thumbUrl: null,
          ...fields,
          followerCount: 0,
          status: 'scheduled',
          activity: null,
          zoneId: null,
          hidden: false,
          reportCount: 0,
          ownerId: null,
          restartDate: null,
          statusUpdatedAt: null,
          statusUpdatedBy: null,
          statusClientAt: null,
        }),
      );
      await this.adminAudit.record(manager, {
        actor,
        action: 'flag.created',
        target: `flag:${created.id}`,
        before: null,
        after: this.adminFlagView(created),
      });
      return {
        flag: created,
        changed: await this.packSync.sync(created.id, manager),
      };
    });
    await this.packSync.invalidatePacks(changed);
    return this.adminFlagView(flag);
  }

  /** 관리자가 깃발 프로필·사진 URL·계획·계획 공개를 고친다. 바뀐 필드만 감사 기록한다. */
  async adminUpdate(id: string, input: unknown, actor: string) {
    const patch = validateAdminFlagInput(input, 'update');
    const { flag, changed } = await this.inNameTransaction(async (manager) => {
      const flags = manager.getRepository(Flag);
      const group = await this.lockGroup(manager, id);
      if (!group)
        throw new NotFoundException({
          code: 'NOT_FOUND',
          message: '깃발을 찾을 수 없습니다.',
        });
      const current = group.flag;
      const festival = await manager.getRepository(AdminFestival).findOne({
        where: { id: current.festivalId },
      });
      if (!festival)
        throw new NotFoundException({
          code: 'NOT_FOUND',
          message: '축제를 찾을 수 없습니다.',
        });
      this.assertPackReferences(festival, patch);
      if (typeof patch.name === 'string' && patch.name !== current.name)
        await this.assertNameFree(manager, group.rows, patch.name);
      const keys = Object.keys(patch) as (keyof Flag)[];
      const before = Object.fromEntries(keys.map((key) => [key, current[key]]));
      Object.assign(current, patch);
      const saved = await flags.save(current);
      const siblingFlagIds = await this.updateSiblings(
        flags,
        group.rows,
        id,
        sharedFields(patch),
      );
      await this.adminAudit.record(manager, {
        actor,
        action: 'flag.updated',
        target: `flag:${id}`,
        before,
        after: {
          ...Object.fromEntries(keys.map((key) => [key, saved[key]])),
          ...(siblingFlagIds.length ? { siblingFlagIds } : {}),
        },
      });
      return {
        flag: saved,
        changed: await this.packSync.syncMany(
          group.rows.map((row) => row.id),
          manager,
        ),
      };
    });
    await this.packSync.invalidatePacks(changed);
    return this.adminFlagView(flag);
  }

  async adminBearers(festivalId: string) {
    if (!(await this.festivals.exists({ where: { id: festivalId } })))
      throw new NotFoundException({ code: 'NOT_FOUND' });
    const bearers = await this.bearers.find({
      where: { festivalId },
      order: { createdAt: 'ASC', id: 'ASC' },
    });
    if (!bearers.length) return { items: [] };
    const [flags, users] = await Promise.all([
      this.flags.find({
        where: { festivalId, id: In(bearers.map((bearer) => bearer.flagId)) },
      }),
      this.users.find({
        select: { id: true, nickname: true },
        where: { id: In(bearers.map((bearer) => bearer.userId)) },
      }),
    ]);
    const flagsById = new Map(flags.map((flag) => [flag.id, flag]));
    const usersById = new Map(users.map((user) => [user.id, user]));
    return {
      items: bearers.flatMap((bearer) => {
        const flag = flagsById.get(bearer.flagId);
        if (!flag) return [];
        return [
          {
            userId: bearer.userId,
            nickname: usersById.get(bearer.userId)?.nickname ?? null,
            flagId: flag.id,
            flagName: flag.name,
            isOwner: bearer.isOwner,
            joinedAt: bearer.createdAt.toISOString(),
            hidden: flag.hidden,
            status: flag.status,
            zoneId: flag.zoneId,
            zoneLabel: flag.zoneLabel,
            activity: flag.activity,
            statusUpdatedAt: flag.statusUpdatedAt?.toISOString() ?? null,
          },
        ];
      }),
    };
  }
}
