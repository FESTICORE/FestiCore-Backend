import { Module } from '@nestjs/common';
import { AdminFestivalModule } from '../festival/admin-festival.module';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ImageStorageService } from '../../storage/image-storage.service';
import { AdminAuditModule } from '../audit/admin-audit.module';
import { CrawlController } from './controller/crawl.controller';
import { CrawlAlertController } from './controller/crawl-alert.controller';
import { OfficialAnnouncementController } from './controller/official-announcement.controller';
import { CrawlTimetableController } from './controller/crawl-timetable.controller';
import { CrawlAlert } from './entity/crawl-alert.entity';
import { ProposalController } from './controller/proposal.controller';
import { CrawlImage } from './entity/crawl-image.entity';
import { CrawlRun } from './entity/crawl-run.entity';
import { CrawlSnapshot } from './entity/crawl-snapshot.entity';
import { CrawlSource } from './entity/crawl-source.entity';
import { CrawlTimetableRevision } from './entity/crawl-timetable-revision.entity';
import { CrawlLineupRevision } from './entity/crawl-lineup-revision.entity';
import { CrawlLineupController } from './controller/crawl-lineup.controller';
import { CrawlLineupRevisionService } from './service/crawl-lineup-revision.service';
import { CrawlArtistImageReview } from './entity/crawl-artist-image-review.entity';
import { CrawlArtistImageReviewController } from './controller/crawl-artist-image-review.controller';
import { CrawlArtistImageReviewService } from './service/crawl-artist-image-review.service';
import { Proposal } from './entity/proposal.entity';
import { CrawlService } from './service/crawl.service';
import { CrawlAlertService } from './service/crawl-alert.service';
import { OfficialAnnouncementService } from './service/official-announcement.service';
import { ReviewedTimetableImportService } from './service/reviewed-timetable-import.service';
import { OfficialArtistPhotoImportService } from './service/official-artist-photo-import.service';
import { OfficialArtistPhotoFileImportService } from './service/official-artist-photo-file-import.service';
import { ProposalService } from './service/proposal.service';
import { CrawlTimetableRevisionService } from './service/crawl-timetable-revision.service';
import { PublicFestivalModule } from '../../public/public-festival.module';

@Module({
  imports: [
    AdminFestivalModule,
    AdminAuditModule,
    PublicFestivalModule,
    TypeOrmModule.forFeature([
      CrawlSource,
      CrawlRun,
      CrawlSnapshot,
      CrawlImage,
      Proposal,
      CrawlAlert,
      CrawlTimetableRevision,
      CrawlLineupRevision,
      CrawlArtistImageReview,
    ]),
  ],
  controllers: [
    CrawlController,
    ProposalController,
    CrawlAlertController,
    OfficialAnnouncementController,
    CrawlTimetableController,
    CrawlLineupController,
    CrawlArtistImageReviewController,
  ],
  providers: [
    CrawlService,
    ProposalService,
    CrawlAlertService,
    OfficialAnnouncementService,
    ReviewedTimetableImportService,
    OfficialArtistPhotoImportService,
    OfficialArtistPhotoFileImportService,
    ImageStorageService,
    CrawlTimetableRevisionService,
    CrawlLineupRevisionService,
    CrawlArtistImageReviewService,
  ],
  exports: [TypeOrmModule],
})
export class CrawlModule {}
