# AdMob 판매자 파일 배포 확인

백엔드는 iOS와 Android가 공통으로 사용하는 AdMob 게시자 `pub-4899603391202457`의 공개 판매자 파일을 제공한다. 광고 요청과 동의는 각 앱의 SDK가 처리한다. 판매자 행의 공개 게시자 ID는 크롤러가 판매 권한 확인에 쓴다. SDK 초기화의 앱 ID는 `ca-app-pub-…~…` 형식이고 광고 단위 ID는 `ca-app-pub-…/…` 형식이다. 앱 ID, 단위 ID, API 키와 자격 증명은 판매자 파일에 담지 않는다.

| 환경 | Git 연동 브랜치 | 확인 URL |
| --- | --- | --- |
| 개발 | `develop` | `https://festicore-dev.up.railway.app/app-ads.txt` |
| 운영 | `main` | `https://festicore.up.railway.app/app-ads.txt` |

두 환경에서 같은 한 줄과 마지막 줄바꿈을 제공한다.

```text
google.com, pub-4899603391202457, DIRECT, f08c47fec0942fa0
```

## 배포 후 확인

1. 기존 GitHub–Railway 브랜치 배포에서 배포 SHA와 성공 상태를 확인한다. `railway up`으로 별도 소스를 올리지 않는다.
2. 각 URL의 GET이 HTTP 200, `text/plain; charset=utf-8`, 위 본문(59 bytes)인지 확인한다. HEAD는 같은 콘텐츠 헤더와 빈 본문이어야 한다. `/api/v1/app-ads.txt`는 404이며 `/api/v1/legal/home`은 HTML 200이어야 한다.
3. App Store의 개발자 웹사이트에 해당하는 Marketing URL과 Play Console의 웹사이트를 실제 등록값으로 확인한다. AdMob 크롤러가 해당 웹사이트 호스트의 루트 `/app-ads.txt`에 접근할 수 있어야 한다. API 도메인에서 200을 확인한 것만으로 스토어 웹사이트 연결이 완료된 것은 아니다.
4. AdMob 앱별 `app-ads.txt` 화면에서 검색된 도메인·게시자 ID·마지막 크롤링 결과를 확인한다. HTTP 200은 크롤러 승인이나 계정·앱 심사 완료의 증거가 아니다.

실제 게시 이후 배포 SHA와 환경별 응답을 기록한다.

## 개인정보 표시와 별도 확인

이 엔드포인트는 개인정보처리방침을 변경하지 않는다. 공개 개인정보처리방침은 `LegalService.privacy()`가 `legal_documents`의 `privacy` 행을 우선 반환하고 행이 없을 때만 소스의 기본 문구를 사용한다. 따라서 기본 문구만으로 실제 게시된 정책을 판단하지 않는다.

모바일 광고 활성화·외부 배포 전에는 현재 게시 정책, 스토어 개인정보 표시, SDK와 앱의 privacy manifest, UMP 설정을 실제 구현과 대조한다. 게시자 파일 배포 여부와 이 확인 결과를 분리해 기록한다.

[Google app-ads.txt 설정 안내](https://support.google.com/admob/answer/9363762?hl=en)
