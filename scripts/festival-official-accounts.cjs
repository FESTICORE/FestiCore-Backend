/**
 * 수집 출처에 공식 SNS 계정이 없는 축제의 공식 계정. 대표 축제 ID 기준이다.
 * instagram은 매일 공식 소식·발표 감지(official-news)에 쓰고, x는 기록만 한다(X API 미사용).
 * 근거는 .spec/official-sns-accounts.md에 둔다. 찾지 못한 축제는 넣지 않는다.
 */
const FESTIVAL_OFFICIAL_ACCOUNTS = Object.freeze({
  // YOUTH CANVAS FESTIVAL
  fst_bf6a1a51fd94a4fd: { instagram: 'https://www.instagram.com/drawy0uth/' },
  // 2026 히어로 락 페스티벌 - 인천
  fst_b671aed7598b2e50: {
    instagram: 'https://www.instagram.com/herorockfestival/',
    x: 'https://x.com/HeroFestival26',
  },
  // 2026 대구힙합페스티벌
  fst_6fdcc4a6be32df3a: { instagram: 'https://www.instagram.com/daeguhiphop/' },
  // COUNTDOWN FANTASY 2026-2027
  fst_c39663182b10a105: {
    instagram: 'https://www.instagram.com/countdownfantasy/',
  },
  // Seoul Winter Music Festival 2027 : Nova Lux
  fst_a420717e550e7e75: {
    instagram: 'https://www.instagram.com/seoulwintermusicfestival/',
  },
  // 2027 FIRST MUSIC STATION
  fst_8edb10a299890c6f: {
    instagram: 'https://www.instagram.com/firstmusicstation/',
  },
  // World DJ Festival 2027
  fst_bc6e6065e5610fc5: {
    instagram: 'https://www.instagram.com/worlddjfestival/',
  },
});

function officialAccounts(id) {
  return FESTIVAL_OFFICIAL_ACCOUNTS[id] ?? null;
}

module.exports = { FESTIVAL_OFFICIAL_ACCOUNTS, officialAccounts };
