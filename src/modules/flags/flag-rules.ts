import { BadRequestException, ConflictException } from '@nestjs/common';
import type { Flag, FlagActivity, FlagLifecycle } from './flag.entity';

export const FLAG_TAGS = new Set(['slam', 'sing', 'train', 'calm', 'newbie']);
export const ACTIVITIES = new Set(['slam', 'sing', 'train', 'calm']);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function validateProfilePatch(value: unknown): Record<string, unknown> {
  if (!isRecord(value) || Object.keys(value).length === 0)
    throw new BadRequestException({
      code: 'VALIDATION',
      message: '수정할 필드가 필요합니다.',
    });
  const allowed = new Set([
    'name',
    'bio',
    'tags',
    'plan',
    'planVisible',
    'homeZoneId',
  ]);
  if (Object.keys(value).some((key) => !allowed.has(key)))
    throw new BadRequestException({
      code: 'VALIDATION',
      message: '허용되지 않은 프로필 필드입니다.',
    });
  if (
    value.name !== undefined &&
    (typeof value.name !== 'string' ||
      [...value.name].length < 2 ||
      [...value.name].length > 20)
  )
    throw new BadRequestException({
      code: 'VALIDATION',
      message: 'name은 2..20자여야 합니다.',
    });
  if (
    value.bio !== undefined &&
    value.bio !== null &&
    (typeof value.bio !== 'string' || [...value.bio].length > 60)
  )
    throw new BadRequestException({
      code: 'VALIDATION',
      message: 'bio는 60자 이하여야 합니다.',
    });
  if (
    value.tags !== undefined &&
    (!Array.isArray(value.tags) ||
      value.tags.length < 1 ||
      value.tags.length > 3 ||
      new Set(value.tags).size !== value.tags.length ||
      value.tags.some(
        (tag: unknown) => typeof tag !== 'string' || !FLAG_TAGS.has(tag),
      ))
  )
    throw new BadRequestException({
      code: 'VALIDATION',
      message: 'tags는 허용된 1..3개 고유 값이어야 합니다.',
    });
  if (
    value.plan !== undefined &&
    (!Array.isArray(value.plan) ||
      value.plan.length > 30 ||
      new Set(value.plan).size !== value.plan.length ||
      value.plan.some((id) => typeof id !== 'string'))
  )
    throw new BadRequestException({
      code: 'VALIDATION',
      message: 'plan은 30개 이하의 고유 셋 ID여야 합니다.',
    });
  if (value.planVisible !== undefined && typeof value.planVisible !== 'boolean')
    throw new BadRequestException({
      code: 'VALIDATION',
      message: 'planVisible은 boolean이어야 합니다.',
    });
  if (
    value.homeZoneId !== undefined &&
    value.homeZoneId !== null &&
    typeof value.homeZoneId !== 'string'
  )
    throw new BadRequestException({
      code: 'VALIDATION',
      message: 'homeZoneId가 올바르지 않습니다.',
    });
  return value;
}

/**
 * 관리자 깃발 생성·편집 입력. 기수 프로필 필드에 외부 사진 URL을 더한다.
 * 생성은 name과 tags가 필요하고, 편집은 바꿀 필드가 하나 이상 필요하다.
 */
export function validateAdminFlagInput(
  value: unknown,
  mode: 'create' | 'update',
): Record<string, unknown> {
  if (!isRecord(value))
    throw new BadRequestException({
      code: 'VALIDATION',
      message: '깃발 요청 형식이 올바르지 않습니다.',
    });
  const { photoUrl, ...profile } = value;
  if (
    photoUrl !== undefined &&
    photoUrl !== null &&
    (typeof photoUrl !== 'string' ||
      photoUrl.length > 500 ||
      !/^https:\/\/\S+$/.test(photoUrl))
  )
    throw new BadRequestException({
      code: 'VALIDATION',
      message: 'photoUrl은 500자 이하의 https URL이어야 합니다.',
    });
  if (
    mode === 'create' &&
    (profile.name === undefined || profile.tags === undefined)
  )
    throw new BadRequestException({
      code: 'VALIDATION',
      message: 'name과 tags가 필요합니다.',
    });
  if (
    mode === 'update' &&
    photoUrl === undefined &&
    !Object.keys(profile).length
  )
    throw new BadRequestException({
      code: 'VALIDATION',
      message: '수정할 필드가 필요합니다.',
    });
  const patch = Object.keys(profile).length
    ? validateProfilePatch(profile)
    : {};
  if (photoUrl === undefined) return patch;
  // 업로드 사진 키가 남아 있으면 공개 URL이 업로드 사진을 가리키므로 함께 지운다.
  return {
    ...patch,
    photoUrl,
    thumbUrl: photoUrl,
    photoKey: null,
    thumbKey: null,
  };
}

/**
 * 직접 쓴 깃발 위치. 앞뒤 공백을 지우고 1..20자(문자 수)이며 제어 문자를 막는다.
 * 존 목록에 맞는 곳이 없을 때 존 ID 대신 쓴다.
 */
export function parseZoneLabel(value: unknown): string {
  const label = typeof value === 'string' ? value.trim() : '';
  const length = [...label].length;
  if (length < 1 || length > 20 || /\p{Cc}/u.test(label))
    throw new BadRequestException({
      code: 'VALIDATION',
      message: 'zoneLabel은 제어 문자 없는 1..20자여야 합니다.',
    });
  return label;
}

/** 존 ID와 직접 쓴 위치 중 보낸 쪽. 둘 다 보내면 막고, 안 보냈으면 undefined. */
function placeInput(
  zoneId: unknown,
  zoneLabel: unknown,
): Pick<Flag, 'zoneId' | 'zoneLabel'> | undefined {
  if (zoneId !== undefined && zoneLabel !== undefined)
    throw new BadRequestException({
      code: 'VALIDATION',
      message: 'zoneId와 zoneLabel을 동시에 보낼 수 없습니다.',
    });
  if (zoneLabel !== undefined)
    return { zoneId: null, zoneLabel: parseZoneLabel(zoneLabel) };
  if (zoneId === undefined) return undefined;
  if (typeof zoneId !== 'string' || !zoneId)
    throw new BadRequestException({
      code: 'VALIDATION',
      message: 'zoneId가 올바르지 않습니다.',
    });
  return { zoneId, zoneLabel: null };
}

export function nextStatus(
  flag: Flag,
  input: unknown,
  now = new Date(),
): Pick<
  Flag,
  | 'status'
  | 'zoneId'
  | 'zoneLabel'
  | 'activity'
  | 'restartDate'
  | 'statusClientAt'
> {
  if (
    !isRecord(input) ||
    !Object.keys(input).every((key) =>
      [
        'zoneId',
        'zoneLabel',
        'activity',
        'status',
        'restart',
        'clientAt',
      ].includes(key),
    )
  )
    throw new BadRequestException({
      code: 'VALIDATION',
      message: '상태 요청 형식이 올바르지 않습니다.',
    });
  const { zoneId, zoneLabel, activity, status, restart, clientAt } = input;
  if (typeof clientAt !== 'string' || Number.isNaN(Date.parse(clientAt)))
    throw new BadRequestException({
      code: 'VALIDATION',
      message: 'clientAt이 필요합니다.',
    });
  const clientTime = Date.parse(clientAt);
  if (clientTime > now.getTime() + 5 * 60_000)
    throw new BadRequestException({
      code: 'VALIDATION',
      message: 'clientAt이 미래입니다.',
    });
  // 서버 처리 시각이 아니라 마지막으로 반영한 clientAt과 비교한다. 오프라인에서 쌓인 변경을
  // 순서대로 보내도 통과하고, 다른 기기의 더 최신 변경보다 오래된 변경만 막는다.
  if (flag.statusClientAt && clientTime < flag.statusClientAt.getTime())
    throw new ConflictException({
      code: 'STATUS_STALE',
      current: statusView(flag),
    });
  if (
    zoneId === undefined &&
    zoneLabel === undefined &&
    activity === undefined &&
    status === undefined
  )
    throw new BadRequestException({
      code: 'VALIDATION',
      message: 'zoneId, zoneLabel, activity, status 중 하나가 필요합니다.',
    });
  // 전이 규칙은 존 ID와 직접 쓴 위치를 같은 위치 입력으로 본다.
  const place = placeInput(zoneId, zoneLabel);
  if (activity !== undefined && !ACTIVITIES.has(activity as string))
    throw new BadRequestException({
      code: 'VALIDATION',
      message: 'activity가 올바르지 않습니다.',
    });
  if (status !== undefined && status !== 'resting' && status !== 'ended')
    throw new BadRequestException({
      code: 'VALIDATION',
      message: 'status가 올바르지 않습니다.',
    });
  if (status && activity)
    throw new BadRequestException({
      code: 'VALIDATION',
      message: 'status와 activity를 동시에 보낼 수 없습니다.',
    });
  const reject = () => {
    throw new ConflictException({
      code: 'FLAG_TRANSITION',
      message: '허용되지 않은 상태 전이입니다.',
    });
  };
  let next: FlagLifecycle = flag.status;
  let nextPlace: Pick<Flag, 'zoneId' | 'zoneLabel'> = {
    zoneId: flag.zoneId,
    zoneLabel: flag.zoneLabel,
  };
  let nextActivity: FlagActivity | null = flag.activity;
  let restartDate = flag.restartDate;
  if (flag.status === 'scheduled') {
    if (status === 'ended' && place === undefined) {
      next = 'ended';
      nextActivity = null;
      nextPlace = { zoneId: null, zoneLabel: null };
    } else if (activity !== undefined && status === undefined) {
      // 존 없이 활동만 골라도 바로 진행 중으로 올린다. 위치는 나중에 보낼 수 있다.
      next = 'active';
      nextPlace = place ?? { zoneId: null, zoneLabel: null };
      nextActivity = activity as FlagActivity;
    } else reject();
  } else if (flag.status === 'active') {
    if (status === 'resting' && place === undefined) {
      next = 'resting';
      nextActivity = 'resting';
    } else if (status === 'ended' && place === undefined) {
      next = 'ended';
      nextActivity = null;
      nextPlace = { zoneId: null, zoneLabel: null };
    } else if (
      status === undefined &&
      (place !== undefined) !== (activity !== undefined)
    ) {
      nextPlace = place ?? nextPlace;
      nextActivity = (activity as FlagActivity | undefined) ?? nextActivity;
    } else reject();
  } else if (flag.status === 'resting') {
    if (status === 'ended' && place === undefined) {
      next = 'ended';
      nextActivity = null;
      nextPlace = { zoneId: null, zoneLabel: null };
    } else if (
      status === undefined &&
      activity !== undefined &&
      place === undefined
    ) {
      next = 'active';
      nextActivity = activity as FlagActivity;
    } else if (
      status === undefined &&
      place !== undefined &&
      activity === undefined
    )
      nextPlace = place;
    else reject();
  } else {
    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Seoul',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);
    if (
      restartDate === today ||
      restart !== true ||
      !activity ||
      status !== undefined
    )
      throw new ConflictException({
        code: 'FLAG_RESTART_REQUIRED',
        message: '하루 한 번만 확인 후 재시작할 수 있습니다.',
      });
    next = 'active';
    nextPlace = place ?? { zoneId: null, zoneLabel: null };
    nextActivity = activity as FlagActivity;
    restartDate = today;
  }
  return {
    status: next,
    ...nextPlace,
    activity: nextActivity,
    restartDate,
    // 허용한 미래 시각(최대 5분)을 그대로 남기면 다른 기수의 정상 변경이 그동안 막히므로 서버 시각으로 자른다.
    statusClientAt: new Date(Math.min(clientTime, now.getTime())),
  };
}

/**
 * 마지막으로 반영한 변경과 같은 clientAt으로 같은 상태를 다시 보낸 요청인지.
 * 새 멱등키로 재전송돼도 이벤트·알림·분당 한도를 다시 쓰지 않고 현재 상태를 돌려준다.
 */
export function repeatsAppliedStatus(flag: Flag, input: unknown): boolean {
  if (!isRecord(input) || typeof input.clientAt !== 'string') return false;
  const clientTime = Date.parse(input.clientAt);
  if (
    !flag.statusClientAt ||
    Number.isNaN(clientTime) ||
    clientTime !== flag.statusClientAt.getTime()
  )
    return false;
  const { zoneId, zoneLabel, activity, status } = input;
  return (
    (status === undefined || status === flag.status) &&
    (zoneId === undefined || zoneId === flag.zoneId) &&
    (zoneLabel === undefined ||
      (typeof zoneLabel === 'string' &&
        flag.zoneLabel !== null &&
        zoneLabel.trim() === flag.zoneLabel)) &&
    (activity === undefined || activity === flag.activity)
  );
}

/** 관리자 강제 변경은 일반 기수의 전이 제한을 우회하되 상태 조합은 검증한다. */
export function forcedStatus(
  input: unknown,
): Pick<Flag, 'status' | 'zoneId' | 'zoneLabel' | 'activity'> {
  if (
    !isRecord(input) ||
    Object.keys(input).some(
      (key) => !['status', 'zoneId', 'zoneLabel', 'activity'].includes(key),
    )
  ) {
    throw new BadRequestException({
      code: 'VALIDATION',
      message: '상태 요청 형식이 올바르지 않습니다.',
    });
  }
  const { status, zoneId, zoneLabel, activity } = input;
  if (!['scheduled', 'active', 'resting', 'ended'].includes(status as string)) {
    throw new BadRequestException({
      code: 'VALIDATION',
      message: 'status가 올바르지 않습니다.',
    });
  }
  if (status === 'scheduled' || status === 'ended') {
    if (zoneId !== null || activity !== null || (zoneLabel ?? null) !== null)
      throw new BadRequestException({
        code: 'VALIDATION',
        message: '대기/종료 상태의 존과 활동은 null이어야 합니다.',
      });
    return {
      status,
      zoneId: null,
      zoneLabel: null,
      activity: null,
    };
  }
  // 관리자 도구는 빈 쪽을 null로 보낼 수 있어 null은 보내지 않은 것으로 본다.
  const place = placeInput(zoneId ?? undefined, zoneLabel ?? undefined);
  const active = status === 'active';
  if (
    !place ||
    (active ? !ACTIVITIES.has(activity as string) : activity !== 'resting')
  )
    throw new BadRequestException({
      code: 'VALIDATION',
      message: active
        ? '활동 중 상태에는 존과 활동이 필요합니다.'
        : '휴식 중 상태에는 존과 resting 활동이 필요합니다.',
    });
  return {
    status: status as FlagLifecycle,
    ...place,
    activity: activity as FlagActivity,
  };
}

export function statusView(flag: Flag) {
  return {
    flagId: flag.id,
    status: flag.status,
    zoneId: flag.zoneId,
    zoneLabel: flag.zoneLabel,
    activity: flag.activity,
    updatedAt: (flag.statusUpdatedAt ?? flag.createdAt).toISOString(),
  };
}

/** 기수 화면용 상태. 마지막으로 바꾼 기수(공동 기수 포함)를 함께 보여 준다. */
export function bearerStatusView(
  flag: Flag,
  nickname: string | null | undefined,
) {
  return {
    ...statusView(flag),
    updatedBy: flag.statusUpdatedBy
      ? { userId: flag.statusUpdatedBy, nickname: nickname ?? '' }
      : null,
  };
}

/**
 * $1 깃발들이 속한 묶음을 (묶음, 원래 기수)별로 나눈다. 원래 기수가 없는 행은 혼자 묶음이 된다.
 * 한 묶음의 festivalId는 서로 달라 (groupId, festivalId) 유니크와 충돌하지 않는다.
 */
export const SPLIT_FLAG_GROUPS_SQL = `
  UPDATE "flags" f SET "groupId" = split."groupId" FROM (
    SELECT "id", min("id") OVER (
      PARTITION BY "groupId", COALESCE("ownerId"::text, "id")
    ) AS "groupId" FROM "flags"
    WHERE "groupId" IN (
      SELECT "groupId" FROM "flags" WHERE "id" = ANY($1::varchar[])
    )
  ) split
  WHERE f."id" = split."id" AND f."groupId" <> split."groupId"`;
