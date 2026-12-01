# 공개 법적 문서

`GET /api/v1/legal/home`, `GET /api/v1/legal/privacy`, `GET /api/v1/legal/terms`는 인증 없이 `200 text/html`을 반환한다. Google OAuth 동의 화면에서 사용자에게 보이는 홈페이지·개인정보 처리 안내·이용약관 URL이다. JSON API의 `code/data/message` 응답 형식은 HTML 문서에는 적용하지 않는다.

홈페이지는 패스티코어 기능을 설명하고 같은 origin의 개인정보 처리 안내·이용약관으로 연결한다. 세 응답에는 `Cache-Control: public, max-age=3600` 및 제한적인 Content Security Policy를 설정한다.

Google 브랜딩 등록 전에 실제 배포 URL이 HTTPS로 접근되는지 확인한다. 공개 문서의 운영 주체, 문의처, 보유기간, 처리 위탁 현황, 효력일은 운영 사실 확인 뒤 확정한다.

기기 삭제와 회원 탈퇴는 같은 트랜잭션 안에서 해당 기기의 관측 이벤트도 삭제한다. 깃발·크루 응답에는 서비스 내부 사용자 ID가 포함될 수 있으므로 공개 문서에서 소셜 로그인 제공자 식별자와 내부 ID를 구분한다.

## 광고 판매자 파일

`GET /app-ads.txt`는 인증 없이 `200 text/plain; charset=utf-8`과 아래 한 줄(끝에 LF 포함)을 반환한다. `Cache-Control`은 `public, max-age=3600`이며 JSON 응답 봉투를 사용하지 않는다. `HEAD /app-ads.txt`는 동일한 콘텐츠 헤더와 빈 본문을 반환한다.

```text
google.com, pub-4899603391202457, DIRECT, f08c47fec0942fa0
```

AdMob에서 확인한 공개 판매자 정보다. Google 자격 증명·DB·광고 요청 프록시를 사용하지 않는다. 이 두 메서드의 경로만 전역 `api/v1` prefix에서 제외한다. `/api/v1/app-ads.txt`는 404이며 기존 `/api/v1/legal/*`와 비공개 API 인증은 유지한다.

환경별 배포와 스토어 웹사이트 확인은 [AdMob 배포 확인](../docs/deployment/ADMOB.md)을 따른다.
