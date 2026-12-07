import sharp from 'sharp';
import {
  artistPlaceholderName,
  artistPlaceholderUrl,
  placeholderInitial,
  renderArtistPlaceholder,
  withPublicPlaceholders,
} from './artist-placeholder';

describe('artist placeholder images', () => {
  it('round-trips an artist name through the public path', () => {
    const url = artistPlaceholderUrl('블랙넛 (Black Nut)')!;
    expect(url).toMatch(
      /^\/api\/v1\/festivals\/artist-placeholders\/[A-Za-z0-9_-]+\.webp$/,
    );
    const key = url
      .split('/')
      .pop()!
      .replace(/\.webp$/, '');
    expect(artistPlaceholderName(key)).toBe('블랙넛 (Black Nut)');
  });

  it('rejects empty, long or non-canonical keys', () => {
    expect(artistPlaceholderUrl('  ')).toBeNull();
    expect(artistPlaceholderUrl('가'.repeat(61))).toBeNull();
    expect(artistPlaceholderName('a+b')).toBeNull();
    expect(
      artistPlaceholderName(Buffer.from(' 공백').toString('base64url')),
    ).toBeNull();
    expect(artistPlaceholderName('')).toBeNull();
  });

  it.each([
    ['블랙넛 (Black Nut)', '블'],
    ['dragon pony', 'D'],
    ['•ㄷㄹ (ㅇㄷㄹ)', 'ㄷ'],
    ['3호선 버터플라이', '3'],
  ])('uses the first letter of %s', (name, letter) => {
    expect(placeholderInitial(name)).toBe(letter);
  });

  it('renders a square WebP', async () => {
    const meta = await sharp(
      await renderArtistPlaceholder('마커스워십'),
    ).metadata();
    expect(meta).toMatchObject({ format: 'webp', width: 512, height: 512 });
  });

  it('fills only missing images in public artists, sets and timetable', () => {
    const real =
      '/api/v1/festivals/images/00000000-0000-4000-8000-000000000001.webp';
    const document = withPublicPlaceholders({
      name: '축제',
      artists: [
        { name: 'CNBLUE', imageUrl: null },
        { name: 'QWER', imageUrl: real },
      ],
      sets: [{ artist: 'CNBLUE', imageUrl: null }],
      timetable: [{ artist: 'QWER', imageUrl: real }],
    });
    expect(document.artists).toEqual([
      {
        name: 'CNBLUE',
        imageUrl: artistPlaceholderUrl('CNBLUE'),
        imagePlaceholder: true,
      },
      { name: 'QWER', imageUrl: real },
    ]);
    expect(document.sets[0]).toMatchObject({ imagePlaceholder: true });
    expect(document.timetable[0]).toEqual({ artist: 'QWER', imageUrl: real });
  });
});
