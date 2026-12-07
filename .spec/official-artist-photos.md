# 출연진 공식 사진 출처 등록

- 대조를 마친 출연진 공식 사진 출처는 `.spec/data/official-artist-photos.tsv`(`# format=festicore-official-artist-photos-v1`)에 둔다. 열은 `festivalSourceUrl`(예매처·민트페이퍼 축제 출처) · `artistName`(축제 출연진 표기) · `pageUrl`(소속사·공식 홈페이지 프로필) · `imageHint`(페이지 안 사진 경로 조각, 8~120자) · `evidence`(대조 근거·날짜)다.
- 행을 추가하기 전에 사진을 직접 열어 팀명·구성원 수 등으로 해당 아티스트임을 확인하고, 공식 페이지의 대표 이미지(og:image)가 로고·배너인지 본문 사진인지 구분한다. 언론사·팬 사이트 사진은 쓰지 않는다. 멜론 아티스트 페이지는 robots.txt가 막아 쓰지 않는다.
- 서버는 기동할 때(`OfficialArtistPhotoImportService`) 행마다 `artist-image` 소스(`seed=reviewed-artist-photo`)를 등록하거나 페이지·경로가 바뀐 소스를 맞추고 바로 수집한다. 수집기는 robots·MIME·디코딩·크기 검사를 통과한 사진만 WebP로 저장하고, 성공하면 자동 발행이 팩을 갱신한다. 공개 정책은 일반 `artist-image` 규칙을 따른다.
- 판독본 시간표의 출연진 표기는 멜론 등 수집 출연진과 같은 아티스트 키가 되도록 `한글 (영문)` 또는 수집 표기 띄어쓰기를 쓴다(예: `캔트비블루 (can’t be blue)`, `서울 전자 음악단`).

## 등록 현황 (2026-12-07)

| 출연진 | 축제 | 공식 페이지 | 대조 |
| --- | --- | --- | --- |
| 드래곤포니 / Dragon Pony | 히어로 락 인천, COUNTDOWN | https://antenna.co.kr/252 | 소속사 안테나 본문 단체 사진(3인) |
| 라쿠나 / Lacuna | 히어로 락 인천, COUNTDOWN | https://mpmgmusic.com/lacuna | 소속사 MPMG 대표 배경 단체 사진(4인) |

## 공식 SNS에만 있는 사진 (파일 반영)

서버 수집기가 읽을 수 없는 공식 인스타그램 게시물에만 사진이 있으면, 사람이 게시물을 열어 계정 이름·구성원 수를 대조한 뒤 원본 파일을 `.spec/data/artist-photos/`에 두고 `.spec/data/official-artist-photo-files.tsv`(`# format=festicore-official-artist-photo-files-v1`)에 축제 출처·출연진 이름·파일·게시물 URL·근거를 적는다. 서버는 기동할 때 `OfficialArtistPhotoFileImportService`로 파일을 검증·WebP 변환해 저장하고, 출처가 게시물 URL인 출연진 사진 소스(seed `reviewed-artist-photo-file`, `enabled=true`, `status='disabled'`)로 등록한다. 예약 수집은 이 소스를 읽지 않는다. 같은 사진은 다시 넣지 않고, 새로 넣으면 자동 발행을 요청한다.
