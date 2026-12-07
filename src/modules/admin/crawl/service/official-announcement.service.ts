import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AdminAuditService } from '../../audit/admin-audit.service';

const FESTIVAL_ID = /^fst_[0-9a-f]{16}$/;
const MEDIA_ID = /^\d{1,40}$/;

export interface OfficialAnnouncementRow {
  festivalId: string;
  festivalName: string | null;
  mediaId: string;
  kind: string;
  caption: string | null;
  imageUrl: string | null;
  permalink: string;
  postedAt: Date;
  detectedAt: Date;
  acknowledgedAt: Date | null;
  acknowledgedBy: string | null;
}

/** 공식 SNS에서 감지한 발표의 관리자 검토 목록. 공개 데이터는 바꾸지 않는다. */
@Injectable()
export class OfficialAnnouncementService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly audit: AdminAuditService,
  ) {}

  async list(status?: string): Promise<{ items: OfficialAnnouncementRow[] }> {
    if (status && status !== 'open' && status !== 'acknowledged')
      throw new BadRequestException('발표 상태가 올바르지 않습니다.');
    const filter =
      status === 'open'
        ? 'WHERE a."acknowledgedAt" IS NULL'
        : status === 'acknowledged'
          ? 'WHERE a."acknowledgedAt" IS NOT NULL'
          : '';
    const items = await this.dataSource.query<OfficialAnnouncementRow[]>(
      `SELECT a."festivalId", f."published"->>'name' AS "festivalName",
         a."mediaId", a."kind", a."caption", a."imageUrl", a."permalink",
         a."postedAt", a."detectedAt", a."acknowledgedAt", a."acknowledgedBy"
       FROM "official_announcements" a
       LEFT JOIN "admin_festivals" f ON f."id" = a."festivalId"
       ${filter}
       ORDER BY a."postedAt" DESC
       LIMIT 100`,
    );
    return { items };
  }

  async acknowledge(festivalId: string, mediaId: string, adminId: string) {
    if (!FESTIVAL_ID.test(festivalId) || !MEDIA_ID.test(mediaId))
      throw new NotFoundException('공식 발표를 찾을 수 없습니다.');
    return this.dataSource.transaction(async (manager) => {
      const rows = await manager.query<OfficialAnnouncementRow[]>(
        `SELECT "festivalId", "mediaId", "acknowledgedAt", "acknowledgedBy"
         FROM "official_announcements"
         WHERE "festivalId" = $1 AND "mediaId" = $2 FOR UPDATE`,
        [festivalId, mediaId],
      );
      const row = rows[0];
      if (!row) throw new NotFoundException('공식 발표를 찾을 수 없습니다.');
      if (row.acknowledgedAt) return row;
      const updated = await manager.query<OfficialAnnouncementRow[]>(
        `UPDATE "official_announcements"
         SET "acknowledgedAt" = now(), "acknowledgedBy" = $3
         WHERE "festivalId" = $1 AND "mediaId" = $2
         RETURNING "festivalId", "mediaId", "acknowledgedAt", "acknowledgedBy"`,
        [festivalId, mediaId, adminId],
      );
      await this.audit.record(manager, {
        actor: adminId,
        action: 'official.announcement.acknowledged',
        target: `official-announcement:${festivalId}:${mediaId}`,
        before: { acknowledgedAt: null, acknowledgedBy: null },
        after: {
          acknowledgedAt: updated[0].acknowledgedAt,
          acknowledgedBy: updated[0].acknowledgedBy,
        },
      });
      return updated[0];
    });
  }
}
