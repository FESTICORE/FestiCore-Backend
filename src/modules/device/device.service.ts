import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { randomUUID } from 'crypto';
import { DataSource, IsNull, Not, Repository } from 'typeorm';
import { AdminFestival } from '../admin/festival/festival.entity';
import { Device, DeviceSubscription } from './device.entity';
import type { DevicePrincipal } from './device-auth.guard';
import { LiveActivityService } from '../notification/live-activity.service';
import {
  DeviceSubscriptionDto,
  LiveActivityDto,
  NotificationSettingsDto,
  RegisterDeviceDto,
  PackDownloadDto,
} from './device.dto';

/** API 항목 이름과 devices 열 이름 */
const NOTIFICATION_SETTING_COLUMNS = {
  flagStatus: 'notifyFlagStatus',
  crewStatus: 'notifyCrewStatus',
  crewGather: 'notifyCrewGather',
  setReminders: 'notifySetReminders',
  homecoming: 'notifyHomecoming',
  packUpdates: 'notifyPackUpdates',
  officialNews: 'notifyOfficialNews',
} as const;

export type NotificationSettings = Record<
  keyof typeof NOTIFICATION_SETTING_COLUMNS,
  boolean
>;

/** 탈퇴로 지워진 기기를 복구해 다시 만든 행의 임시 버전 값. 다음 등록이 실제 값으로 바꾼다. */
export const RECOVERED_DEVICE_VERSION = 'recovered';
@Injectable()
export class DeviceService {
  private readonly logger = new Logger(DeviceService.name);
  private lastRateLimitCleanupMinute = Math.floor(Date.now() / 60_000);

  constructor(
    @InjectRepository(Device) private readonly devices: Repository<Device>,
    @InjectRepository(DeviceSubscription)
    private readonly subscriptions: Repository<DeviceSubscription>,
    @InjectRepository(AdminFestival)
    private readonly festivals: Repository<AdminFestival>,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly dataSource: DataSource,
    private readonly liveActivity: LiveActivityService,
  ) {}

  async register(
    id: string,
    body: RegisterDeviceDto,
    principal: DevicePrincipal,
  ) {
    this.requireId(id);
    try {
      new Intl.DateTimeFormat('en', { timeZone: body.timezone });
    } catch {
      throw new BadRequestException('지원하지 않는 timezone입니다.');
    }
    const platform = body.platform ?? 'ios';
    // Android는 APNs 열을 비우고 fcmToken만 쓴다. iOS는 fcmToken을 건드리지 않는다.
    const pushValues =
      platform === 'android'
        ? {
            apnsToken: null,
            apnsEnvironment: null,
            liveActivityPushToStartToken: null,
            fcmToken: body.fcmToken ?? null,
          }
        : {
            ...(body.apnsToken !== undefined
              ? { apnsToken: body.apnsToken }
              : {}),
            ...(body.liveActivityPushToStartToken !== undefined
              ? {
                  liveActivityPushToStartToken:
                    body.liveActivityPushToStartToken,
                }
              : {}),
            apnsEnvironment: body.apnsEnvironment,
          };
    const values = {
      ...pushValues,
      appVersion: body.appVersion,
      osVersion: body.osVersion,
      locale: body.locale,
      timezone: body.timezone,
    };
    const device = await this.devices.findOne({ where: { id } });
    const userId = principal.kind === 'user' ? principal.userId : null;
    let deviceTokenId: string | null = null;
    if (!device) {
      deviceTokenId = principal.kind === 'anonymous' ? randomUUID() : null;
      try {
        await this.devices.insert({
          id,
          userId,
          deviceTokenId,
          platform,
          apnsToken: body.apnsToken ?? null,
          liveActivityPushToStartToken:
            body.liveActivityPushToStartToken ?? null,
          ...values,
        });
      } catch (error) {
        if ((error as { code?: string }).code === '23505') {
          throw new ForbiddenException('이미 등록된 기기입니다.');
        }
        throw error;
      }
    } else {
      if (principal.kind === 'anonymous')
        throw new ForbiddenException('이미 등록된 기기입니다.');
      const owned = await this.ownedDevice(id, principal);
      // 복구로 다시 만든 행은 플랫폼을 몰라 첫 등록에서 정한다.
      const recovered = owned.appVersion === RECOVERED_DEVICE_VERSION;
      if (!recovered && (owned.platform ?? 'ios') !== platform)
        throw new ForbiddenException(
          '다른 플랫폼으로 등록된 기기입니다. 새 기기 ID로 등록하세요.',
        );
      deviceTokenId = principal.kind === 'device' ? principal.tokenId : null;
      const update = await this.devices.update(
        this.ownerCondition(id, principal),
        {
          ...values,
          ...(recovered ? { platform } : {}),
        },
      );
      if (update.affected !== 1) {
        throw new ForbiddenException('기기 소유권을 확인할 수 없습니다.');
      }
    }
    const subscriptions = await this.subscriptions.find({
      where: { deviceId: id },
    });
    const deviceAccessToken = deviceTokenId
      ? await this.jwt.signAsync(
          { typ: 'device', sub: id, jti: deviceTokenId },
          {
            secret: this.config.get<string>('auth.jwt.accessSecret'),
            expiresIn: '365d',
          },
        )
      : undefined;
    return {
      deviceId: id,
      userId,
      ...(deviceAccessToken ? { deviceAccessToken } : {}),
      subscriptions: subscriptions.map(
        ({
          festivalId,
          packUpdates,
          festivalStarts,
          pinned,
          reminders,
          pinnedAt,
        }) => ({
          festivalId,
          packUpdates,
          festivalStarts,
          pinned,
          reminders,
          pinnedAt,
        }),
      ),
    };
  }

  async get(id: string, principal: DevicePrincipal) {
    const device = await this.ownedDevice(id, principal);
    return {
      deviceId: device.id,
      userId: device.userId,
      platform: device.platform,
      appVersion: device.appVersion,
      osVersion: device.osVersion,
      locale: device.locale,
      timezone: device.timezone,
      apnsEnvironment: device.apnsEnvironment,
    };
  }

  async bindUser(
    id: string,
    deviceAccessToken: string,
    principal: DevicePrincipal,
  ) {
    this.requireId(id);
    if (principal.kind !== 'user')
      throw new ForbiddenException('사용자 인증이 필요합니다.');
    let payload: { typ?: string; sub?: string; jti?: string };
    try {
      payload = await this.jwt.verifyAsync(deviceAccessToken, {
        secret: this.config.get<string>('auth.jwt.accessSecret'),
      });
    } catch {
      throw new ForbiddenException('유효하지 않은 기기 토큰입니다.');
    }
    if (payload.typ !== 'device' || payload.sub !== id || !payload.jti)
      throw new ForbiddenException('기기 토큰과 기기 ID가 다릅니다.');
    const result = await this.devices.update(
      { id, userId: IsNull(), deviceTokenId: payload.jti },
      { userId: principal.userId },
    );
    if (result.affected !== 1) {
      const alreadyBound = await this.devices.findOne({
        where: { id, userId: principal.userId, deviceTokenId: payload.jti },
      });
      if (!alreadyBound)
        throw new ForbiddenException('기기 소유권을 확인할 수 없습니다.');
    }
    return { deviceId: id, userId: principal.userId };
  }

  async unbindUser(id: string, unbindKey: string, principal: DevicePrincipal) {
    this.requireId(id);
    this.requireId(unbindKey);
    if (principal.kind !== 'user')
      throw new ForbiddenException('사용자 인증이 필요합니다.');
    const deviceAccessToken = await this.jwt.signAsync(
      { typ: 'device', sub: id, jti: unbindKey },
      {
        secret: this.config.get<string>('auth.jwt.accessSecret'),
        expiresIn: '365d',
      },
    );
    await this.dataSource.transaction(async (manager) => {
      const result = await manager.update(
        Device,
        { id, userId: principal.userId },
        { userId: null, deviceTokenId: unbindKey },
      );
      if (result.affected !== 1) {
        const previouslyUnbound = await manager.findOne(Device, {
          where: { id, userId: IsNull(), deviceTokenId: unbindKey },
        });
        if (!previouslyUnbound)
          throw new ForbiddenException('기기 소유권을 확인할 수 없습니다.');
        return;
      }
      await this.liveActivity.endDeviceForUnbind(id, manager);
      await manager.update(
        Device,
        { id, deviceTokenId: unbindKey },
        {
          apnsToken: null,
          fcmToken: null,
          liveActivityPushToStartToken: null,
          liveActivityPushToken: null,
          liveActivityFestivalId: null,
          liveActivityId: null,
        },
      );
      await manager.query(
        `UPDATE "notification_deliveries" SET "status" = 'cancelled',
           "leaseUntil" = NULL, "lastErrorCode" = 'USER_UNBOUND'
         WHERE "deviceId" = $1 AND ("eventKey" LIKE 'live-activity-performance:%'
           OR "eventKey" LIKE 'live-activity-start:%')
           AND "status" IN ('pending', 'leased')`,
        [id],
      );
    });
    return { deviceId: id, userId: null, deviceAccessToken };
  }

  async recoverUnbindUser(
    id: string,
    unbindKey: string,
    principal: DevicePrincipal,
  ) {
    this.requireId(id);
    this.requireId(unbindKey);
    const deviceAccessToken = await this.jwt.signAsync(
      { typ: 'device', sub: id, jti: unbindKey },
      {
        secret: this.config.get<string>('auth.jwt.accessSecret'),
        expiresIn: '365d',
      },
    );
    await this.dataSource.transaction(async (manager) => {
      const result =
        principal.kind === 'device'
          ? await manager.update(
              Device,
              { id, userId: Not(IsNull()), deviceTokenId: principal.tokenId },
              { userId: null, deviceTokenId: unbindKey },
            )
          : { affected: 0 };
      if (result.affected !== 1) {
        const previouslyUnbound = await manager.findOne(Device, {
          where: { id, userId: IsNull(), deviceTokenId: unbindKey },
        });
        if (previouslyUnbound) return;
        // 탈퇴가 기기 행을 지운 뒤 앱이 남은 연결 정보로 복구하면 같은 ID의 익명 기기로 다시 만든다.
        // 다음 기기 등록이 앱 버전·OS·로케일·플랫폼과 푸시 토큰을 채운다.
        if (await manager.exists(Device, { where: { id } }))
          throw new ForbiddenException('기기 소유권을 확인할 수 없습니다.');
        await manager.insert(Device, {
          id,
          userId: null,
          deviceTokenId: unbindKey,
          appVersion: RECOVERED_DEVICE_VERSION,
          osVersion: RECOVERED_DEVICE_VERSION,
          locale: 'und',
          timezone: 'UTC',
        });
        return;
      }
      await this.liveActivity.endDeviceForUnbind(id, manager);
      await manager.update(
        Device,
        { id, deviceTokenId: unbindKey },
        {
          apnsToken: null,
          fcmToken: null,
          liveActivityPushToStartToken: null,
          liveActivityPushToken: null,
          liveActivityFestivalId: null,
          liveActivityId: null,
        },
      );
      await manager.query(
        `UPDATE "notification_deliveries" SET "status" = 'cancelled',
           "leaseUntil" = NULL, "lastErrorCode" = 'USER_UNBOUND'
         WHERE "deviceId" = $1 AND ("eventKey" LIKE 'live-activity-performance:%'
           OR "eventKey" LIKE 'live-activity-start:%')
           AND "status" IN ('pending', 'leased')`,
        [id],
      );
    });
    return { deviceId: id, userId: null, deviceAccessToken };
  }

  async remove(id: string, principal: DevicePrincipal) {
    await this.ownedDevice(id, principal);
    await this.dataSource.transaction(async (manager) => {
      const result = await manager.delete(
        Device,
        this.ownerCondition(id, principal),
      );
      if (result.affected !== 1)
        throw new ForbiddenException('기기 소유권을 확인할 수 없습니다.');
      await manager.query('DELETE FROM "metric_events" WHERE "deviceId" = $1', [
        id,
      ]);
    });
  }

  async notificationSettings(
    id: string,
    principal: DevicePrincipal,
  ): Promise<NotificationSettings> {
    return this.settingsView(await this.ownedDevice(id, principal));
  }

  /** 보낸 항목만 바꾸고 바뀐 전체 설정을 돌려준다. */
  async updateNotificationSettings(
    id: string,
    body: NotificationSettingsDto,
    principal: DevicePrincipal,
  ): Promise<NotificationSettings> {
    const device = await this.ownedDevice(id, principal);
    const changes: Partial<Device> = {};
    for (const [key, column] of Object.entries(NOTIFICATION_SETTING_COLUMNS)) {
      const value = body[key as keyof NotificationSettingsDto];
      if (typeof value === 'boolean') {
        changes[column] = value;
        device[column] = value;
      }
    }
    if (Object.keys(changes).length > 0) {
      const result = await this.devices.update(
        this.ownerCondition(id, principal),
        changes,
      );
      if (result.affected !== 1)
        throw new ForbiddenException('기기 소유권을 확인할 수 없습니다.');
    }
    return this.settingsView(device);
  }

  private settingsView(device: Device): NotificationSettings {
    return Object.fromEntries(
      Object.entries(NOTIFICATION_SETTING_COLUMNS).map(([key, column]) => [
        key,
        device[column] !== false,
      ]),
    ) as NotificationSettings;
  }

  async startLiveActivity(
    id: string,
    body: LiveActivityDto,
    principal: DevicePrincipal,
  ) {
    await this.ownedDevice(id, principal);
    await this.publishedFestival(body.festivalId);
    await this.dataSource.transaction(async (manager) => {
      const current = await manager.findOne(Device, {
        where: this.ownerCondition(id, principal),
        select: { id: true, liveActivityId: true },
      });
      // 같은 활동의 토큰 교체는 등록 시각을 유지해 iOS의 8시간 한도와 맞춘다.
      const isNewActivity = current?.liveActivityId !== body.activityId;
      const result = await manager.update(
        Device,
        this.ownerCondition(id, principal),
        {
          liveActivityFestivalId: body.festivalId,
          liveActivityId: body.activityId,
          liveActivityPushToken: body.pushToken,
          ...(isNewActivity ? { liveActivityRegisteredAt: new Date() } : {}),
        },
      );
      if (result.affected !== 1)
        throw new ForbiddenException('기기 소유권을 확인할 수 없습니다.');
      await this.liveActivity.enqueueDevice(id, manager);
    });
  }

  async stopLiveActivity(id: string, principal: DevicePrincipal) {
    await this.ownedDevice(id, principal);
    await this.dataSource.transaction(async (manager) => {
      const result = await manager.update(
        Device,
        this.ownerCondition(id, principal),
        {
          liveActivityFestivalId: null,
          liveActivityId: null,
          liveActivityPushToken: null,
        },
      );
      if (result.affected !== 1)
        throw new ForbiddenException('기기 소유권을 확인할 수 없습니다.');
      await this.liveActivity.stopDevice(id, manager);
    });
  }

  async subscribe(
    id: string,
    festivalId: string,
    body: DeviceSubscriptionDto,
    principal: DevicePrincipal,
  ) {
    await this.ownedDevice(id, principal);
    await this.publishedFestival(festivalId);
    await this.limitSubscriptionWrites(id);
    const previous = await this.subscriptions.findOne({
      where: { deviceId: id, festivalId },
    });
    const pinned = body.pinned;
    const pinnedAt = pinned
      ? previous?.pinned
        ? previous.pinnedAt
        : new Date()
      : null;
    const reminders = body.reminders ?? previous?.reminders ?? true;
    const packUpdates = body.packUpdates ?? previous?.packUpdates ?? false;
    const festivalStarts =
      body.festivalStarts ?? previous?.festivalStarts ?? true;
    await this.subscriptions.save({
      deviceId: id,
      festivalId,
      pinned,
      pinnedAt,
      reminders,
      packUpdates,
      festivalStarts,
      packDownloadedVersion: previous?.packDownloadedVersion ?? null,
    });
    return {
      festivalId,
      pinned,
      pinnedAt,
      reminders,
      packUpdates,
      festivalStarts,
    };
  }

  async listSubscriptions(id: string, principal: DevicePrincipal) {
    await this.ownedDevice(id, principal);
    const subscriptions = await this.subscriptions.find({
      where: { deviceId: id },
    });
    return {
      items: subscriptions.map(
        ({
          festivalId,
          packUpdates,
          festivalStarts,
          pinned,
          reminders,
          pinnedAt,
        }) => ({
          festivalId,
          packUpdates,
          festivalStarts,
          pinned,
          reminders,
          pinnedAt,
        }),
      ),
    };
  }

  async unsubscribe(
    id: string,
    festivalId: string,
    principal: DevicePrincipal,
  ) {
    await this.ownedDevice(id, principal);
    await this.subscriptions.delete({ deviceId: id, festivalId });
  }

  async acknowledgePackDownload(
    id: string,
    festivalId: string,
    body: PackDownloadDto,
    principal: DevicePrincipal,
  ) {
    await this.ownedDevice(id, principal);
    const subscription = await this.subscriptions.findOne({
      where: { deviceId: id, festivalId },
    });
    if (!subscription) throw new NotFoundException('구독을 찾을 수 없습니다.');
    const festival = await this.publishedFestival(festivalId);
    if (body.packVersion !== festival.publishedVersion)
      throw new BadRequestException('현재 발행된 팩 버전과 일치하지 않습니다.');
    await this.subscriptions.update(
      { deviceId: id, festivalId },
      { packDownloadedVersion: body.packVersion },
    );
  }

  private requireId(id: string) {
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        id,
      )
    )
      throw new BadRequestException('deviceId는 UUID v4여야 합니다.');
  }

  private async limitSubscriptionWrites(id: string): Promise<void> {
    const now = Date.now();
    const minute = Math.floor(now / 60_000);
    const rows = await this.dataSource.query<{ count: number }[]>(
      `INSERT INTO device_subscription_rate_limits ("deviceId", minute, count)
       VALUES ($1, $2, 1)
       ON CONFLICT ("deviceId", minute) DO UPDATE
       SET count = device_subscription_rate_limits.count + 1
       WHERE device_subscription_rate_limits.count < 10
       RETURNING count`,
      [id, minute],
    );
    if (rows.length === 0) {
      throw new HttpException(
        {
          code: 'RATE_LIMITED',
          message: '기기별 구독 변경 횟수를 초과했습니다.',
        },
        429,
      );
    }
    if (minute - this.lastRateLimitCleanupMinute >= 60) {
      this.lastRateLimitCleanupMinute = minute;
      try {
        await this.dataSource.query(
          'DELETE FROM device_subscription_rate_limits WHERE minute < $1',
          [minute - 1_440],
        );
      } catch {
        this.logger.warn('지난 기기 구독 제한 기록 정리에 실패했습니다.');
      }
    }
  }

  private ownerCondition(id: string, principal: DevicePrincipal) {
    if (principal.kind === 'user') return { id, userId: principal.userId };
    if (principal.kind === 'device')
      return { id, userId: IsNull(), deviceTokenId: principal.tokenId };
    throw new ForbiddenException('기기 인증이 필요합니다.');
  }

  private async ownedDevice(
    id: string,
    principal: DevicePrincipal,
  ): Promise<Device> {
    this.requireId(id);
    const device = await this.devices.findOne({ where: { id } });
    if (!device) throw new NotFoundException('등록되지 않은 기기입니다.');
    if (
      principal.kind === 'anonymous' ||
      (principal.kind === 'user' && device.userId !== principal.userId) ||
      (principal.kind === 'device' &&
        (device.id !== principal.deviceId ||
          device.userId !== null ||
          device.deviceTokenId !== principal.tokenId))
    )
      throw new ForbiddenException('기기 소유자가 다릅니다.');
    return device;
  }

  private async publishedFestival(id: string) {
    if (!/^fst_[0-9a-z]+$/.test(id))
      throw new BadRequestException('festivalId 형식이 올바르지 않습니다.');
    const festival = await this.festivals.findOne({ where: { id } });
    if (!festival?.published || festival.publishedVersion < 1)
      throw new NotFoundException({
        code: 'FESTIVAL_NOT_FOUND',
        message: '공개된 페스티벌을 찾을 수 없습니다.',
      });
    return festival;
  }
}
