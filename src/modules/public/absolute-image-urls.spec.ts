import type { Request } from 'express';
import { publicOrigin, withAbsoluteImageUrls } from './absolute-image-urls';

function request(host: string | undefined, protocol = 'https'): Request {
  return { header: () => host, protocol } as unknown as Request;
}

describe('absolute-image-urls', () => {
  it('요청 도메인으로 https 주소를 만든다', () => {
    expect(publicOrigin(request('festicore.up.railway.app'))).toBe(
      'https://festicore.up.railway.app',
    );
    expect(publicOrigin(request('localhost:3000', 'http'))).toBe(
      'http://localhost:3000',
    );
  });

  it('호스트가 없거나 형식이 이상하면 null', () => {
    expect(publicOrigin(request(undefined))).toBeNull();
    expect(publicOrigin(request('evil.com/x?'))).toBeNull();
  });

  it('서버 사진 경로만 전체 주소로 바꾸고 나머지는 그대로 둔다', () => {
    const createdAt = new Date('2026-12-07T00:00:00Z');
    const document = {
      thumbUrl: '/api/v1/festivals/images/a.webp',
      posterUrl: null,
      sourceUrl: 'https://ticket.melon.com/performance/index.htm?prodId=1',
      createdAt,
      artists: [
        {
          name: '아월',
          imageUrl: '/api/v1/festivals/artist-placeholders/x.webp',
        },
        { name: '결', imageUrl: 'https://cdn.example.com/a.webp' },
      ],
      note: '/api/v1/flags/flg_1/photo',
    };
    const result = withAbsoluteImageUrls(
      document,
      'https://festicore.up.railway.app',
    );
    expect(result.thumbUrl).toBe(
      'https://festicore.up.railway.app/api/v1/festivals/images/a.webp',
    );
    expect(result.artists[0].imageUrl).toBe(
      'https://festicore.up.railway.app/api/v1/festivals/artist-placeholders/x.webp',
    );
    expect(result.artists[1].imageUrl).toBe('https://cdn.example.com/a.webp');
    expect(result.sourceUrl).toBe(document.sourceUrl);
    expect(result.posterUrl).toBeNull();
    expect(result.createdAt).toBe(createdAt);
    expect(result.note).toBe('/api/v1/flags/flg_1/photo');
    expect(document.thumbUrl).toBe('/api/v1/festivals/images/a.webp');
  });

  it('도메인을 모르면 문서를 바꾸지 않는다', () => {
    const document = { thumbUrl: '/api/v1/festivals/images/a.webp' };
    expect(withAbsoluteImageUrls(document, null)).toBe(document);
  });
});
