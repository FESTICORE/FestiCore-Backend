import { AuthModule } from './auth/auth.module';
import { HealthModule } from './health/health.module';
import { AdminFestivalModule } from './admin/festival/admin-festival.module';
import { FlagsModule } from './flags/flags.module';
import { PublicFestivalModule } from './public/public-festival.module';
import { CrewModule } from './crews/crew.module';
import { ScheduleModule } from './schedule/schedule.module';
import { CrawlModule } from './admin/crawl/crawl.module';
import { DeviceModule } from './device/device.module';
import { NotificationModule } from './notification/notification.module';
import { MetricsModule } from './metrics/metrics.module';
import { AdminAuditModule } from './admin/audit/admin-audit.module';
import { AdminPushModule } from './admin/push/admin-push.module';
import { AdminAnalyticsModule } from './admin/analytics/admin-analytics.module';
import { RedisModule } from './redis/redis.module';
import { LegalModule } from './legal/legal.module';
import { NoticesModule } from './notices/notices.module';
import { AdsConfigModule } from './ads-config/ads-config.module';

/**
 * app.module imports 에 펼칠(...) 기능 모듈 목록.
 * 새 기능 모듈을 추가하면 이 배열에만 등록하면 된다.
 * (ConfigModule/TypeOrmModule 처럼 설정이 붙은 루트 모듈은 제외)
 */
export const featureModules = [
  RedisModule,
  LegalModule,
  NoticesModule,
  AdsConfigModule,
  HealthModule,
  AuthModule,
  AdminFestivalModule,
  FlagsModule,
  PublicFestivalModule,
  CrewModule,
  ScheduleModule,
  CrawlModule,
  DeviceModule,
  NotificationModule,
  MetricsModule,
  AdminAuditModule,
  AdminPushModule,
  AdminAnalyticsModule,
];
