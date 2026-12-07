import { createHash } from 'crypto';
import sharp from 'sharp';

/**
 * 공식 사진이 없는 출연진의 대체 이미지. 이름 첫 글자와 이름별 색만 쓰고 얼굴을 만들지 않는다.
 * 경로에 이름을 base64url로 넣어 서버가 상태 없이 같은 이미지를 다시 만든다.
 */
const PREFIX = '/api/v1/festivals/artist-placeholders/';
const MAX_NAME = 60;
const SIZE = 512;
const PALETTE = [
  ['#FF5A1F', '#FF9A5C'],
  ['#6C4BFF', '#A48BFF'],
  ['#0FA3B1', '#5FD4DC'],
  ['#E0457B', '#F58FB0'],
  ['#2F6BFF', '#7FA3FF'],
  ['#1F9D55', '#6FD39A'],
  ['#C77D0A', '#F2B54A'],
  ['#3A3F58', '#7A8099'],
];

function validName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.trim().length > 0 &&
    [...name.trim()].length <= MAX_NAME
  );
}

export function artistPlaceholderUrl(name: unknown): string | null {
  if (!validName(name)) return null;
  return `${PREFIX}${Buffer.from(name.trim(), 'utf8').toString('base64url')}.webp`;
}

/** 경로 키를 이름으로 되돌린다. 형식이 다르면 null. */
export function artistPlaceholderName(key: string): string | null {
  if (!/^[A-Za-z0-9_-]{1,320}$/.test(key)) return null;
  const name = Buffer.from(key, 'base64url').toString('utf8');
  if (!validName(name) || name.trim() !== name) return null;
  if (Buffer.from(name, 'utf8').toString('base64url') !== key) return null;
  return name;
}

/** 표시 글자: 괄호 앞 주 이름의 첫 글자(영문은 대문자). */
export function placeholderInitial(name: string): string {
  const primary = name.replace(/[([（].*$/, '').trim() || name.trim();
  const letter =
    [...primary.replace(/^[^\p{L}\p{N}]+/u, '')][0] ?? [...primary][0];
  return letter.toLocaleUpperCase('en-US');
}

function escapeXml(value: string): string {
  return value.replace(
    /[<>&'"]/g,
    (c) =>
      ({
        '<': '&lt;',
        '>': '&gt;',
        '&': '&amp;',
        "'": '&apos;',
        '"': '&quot;',
      })[c]!,
  );
}

export async function renderArtistPlaceholder(name: string): Promise<Buffer> {
  const hash = createHash('sha256').update(name).digest();
  const [from, to] = PALETTE[hash[0] % PALETTE.length];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${from}"/><stop offset="1" stop-color="${to}"/></linearGradient></defs>
<rect width="${SIZE}" height="${SIZE}" fill="url(#g)"/>
<text x="50%" y="50%" dy=".35em" text-anchor="middle" font-family="Noto Sans CJK KR, Noto Sans KR, Apple SD Gothic Neo, sans-serif" font-weight="700" font-size="240" fill="#FFFFFF">${escapeXml(placeholderInitial(name))}</text>
</svg>`;
  return sharp(Buffer.from(svg)).webp({ quality: 80 }).toBuffer();
}

/** 공식 사진이 없으면 대체 이미지 경로를 넣고 `imagePlaceholder: true`로 표시한다. */
function withPlaceholder(item: unknown, nameKey: 'name' | 'artist'): unknown {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
  const record = item as Record<string, unknown>;
  if (record.imageUrl) return item;
  const url = artistPlaceholderUrl(record[nameKey]);
  return url ? { ...record, imageUrl: url, imagePlaceholder: true } : item;
}

/**
 * 공개 상세·팩 응답의 출연진(`artists`)·공연(`sets`·`timetable`)에 대체 이미지를 넣는다.
 * 저장 데이터와 서비스 계산(공식 사진 판정)은 바꾸지 않고 HTTP 응답에서만 적용한다.
 */
export function withPublicPlaceholders<T>(document: T): T {
  if (!document || typeof document !== 'object') return document;
  const result = { ...(document as Record<string, unknown>) };
  for (const [key, nameKey] of [
    ['artists', 'name'],
    ['sets', 'artist'],
    ['timetable', 'artist'],
  ] as const)
    if (Array.isArray(result[key]))
      result[key] = (result[key] as unknown[]).map((item) =>
        withPlaceholder(item, nameKey),
      );
  return result as T;
}
