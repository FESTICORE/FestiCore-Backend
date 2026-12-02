import { RequestMethod } from '@nestjs/common';

export const GLOBAL_PREFIX = 'api/v1';
export const GLOBAL_PREFIX_OPTIONS = {
  exclude: [
    { path: 'app-ads.txt', method: RequestMethod.GET },
    { path: 'app-ads.txt', method: RequestMethod.HEAD },
  ],
};
