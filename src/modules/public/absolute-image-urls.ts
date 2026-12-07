import type { IncomingHttpHeaders } from 'node:http';
import type { Request } from 'express';

/** 서버가 저장해 내려주는 공개 사진 경로. */
const IMAGE_PATH = /^\/api\/v1\/festivals\/[^?#\s]+\.webp$/;
const HOST = /^[a-z0-9.-]+(?::\d{1,5})?$/i;

/**
 * 요청이 들어온 도메인. 프록시 뒤에서는 X-Forwarded-Proto(trust proxy)로 https를 판단한다.
 * 호스트 형식이 이상하면 null을 돌려 상대 경로를 그대로 둔다.
 */
export function publicOrigin(request: Request): string | null {
  return originFrom(request.header('host'), request.protocol);
}

/**
 * 웹소켓 연결 요청(IncomingMessage)의 도메인. 프록시가 넘긴 첫 X-Forwarded-Proto가 http일 때만 http다.
 */
export function socketOrigin(headers: IncomingHttpHeaders): string | null {
  const forwarded = headers['x-forwarded-proto'];
  const proto = (Array.isArray(forwarded) ? forwarded[0] : forwarded)
    ?.split(',')[0]
    ?.trim()
    .toLowerCase();
  return originFrom(headers.host, proto);
}

function originFrom(
  rawHost: string | undefined,
  protocol: string | undefined,
): string | null {
  const host = rawHost?.trim();
  if (!host || !HOST.test(host)) return null;
  return `${protocol === 'http' ? 'http' : 'https'}://${host.toLowerCase()}`;
}

/**
 * 응답 안의 서버 사진 경로(`/api/v1/festivals/...webp`)를 전체 주소로 바꾼다.
 * 이미 전체 주소인 값과 다른 문자열은 그대로 둔다.
 */
export function withAbsoluteImageUrls<T>(
  document: T,
  origin: string | null,
): T {
  if (!origin) return document;
  const visit = (value: unknown): unknown => {
    if (typeof value === 'string')
      return IMAGE_PATH.test(value) ? `${origin}${value}` : value;
    if (Array.isArray(value)) return value.map(visit);
    const proto: unknown =
      value && typeof value === 'object' ? Object.getPrototypeOf(value) : 0;
    if (proto === Object.prototype || proto === null) {
      const result: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value as object))
        result[key] = visit(item);
      return result;
    }
    return value;
  };
  return visit(document) as T;
}
