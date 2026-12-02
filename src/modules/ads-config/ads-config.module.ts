import { Module } from '@nestjs/common';
import { AdsConfigController } from './ads-config.controller';

@Module({ controllers: [AdsConfigController] })
export class AdsConfigModule {}
