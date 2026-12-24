# 토스 전체 섹터 스냅샷 (섹터 메뉴 대안 A · PR1)

스크리닝 614개와 기존 섹터 로테이션 점수는 그대로 두고, 토스 전체 섹터 데이터는
`/sectors` 표시 전용 새 경로로 분리한다. 이 문서는 PR1(수집·스냅샷)의 계약이며,
계산(PR2)과 화면(PR3)은 아직 포함하지 않는다.

## 모듈

- `scripts/toss-sector-snapshot.ts` — 수집·파서·스키마·순수함수. 기본 비활성이며
  `enabled: true`를 명시한 호출자(정기 수집기)만 실호출한다. 인증·기준 URL은
  `fetchJson` 제공자가 책임진다.
- `tests/toss-sector-snapshot.test.ts` — fixture 기반 파서·수집·규칙 테스트.
  실호출은 아직 검증되지 않았다(키 없음). 첫 실호출에서 원본 응답(`raw`)과 파서를
  대조해 봉투 형태·rate limit·`changeRate` 0/null 구분을 확인해야 한다.

## 수집 순서

1. `GET /api/v1/sectors` 1회 — 섹터 마스터(sectorId·name·depth·parentSectorId).
2. `GET /api/v1/sectors/rankings` 12회 — marketCountry=KR,
   type TOP_GAINERS·MARKET_TRADING_AMOUNT × duration 1d·1w·1mo·3mo·6mo·1y.
3. depth 0·1 중 랭킹에 없거나 `changeRate`가 0인 섹터는
   `GET /api/v1/sectors/{sectorId}` 상세로 등락률만 보완한다.
   거래대금·시가총액은 원천이 없어 결측(null)으로 남긴다.

결측은 0으로 채우지 않는다. `tradingAmount`는 duration 누적값이고
`marketCapitalization`은 중복 소속이 가능하므로 합계·점유율은 만들지 않는다.
수집 실패는 예외를 던지지 않는다: 마스터 실패는 `FAILED`, 부분 실패는
`complete: false`와 `warnings`로 남겨 정기 스크리닝 게시를 막지 않는다.

## 스냅샷 파일

- 파일명: `toss-sector-snapshot-YYYYMMDD.json` (`tossSectorSnapshotFileName`).
- screening 번들과 분리해 저장하고, 기준일(`asOfDate`)·수집시각(`collectedAt`)·
  수집 역할(`collectionRole`)·원본 응답(`raw`)을 보존한다.

## MSG-135 보완 1 — 가상지수 중복 누적 방지

- `collectionRole: "confirmed"`(20:10 확정)만 기준일당 1회 누적한다.
- `collectionRole: "correction"`(08:15)은 같은 기준일의 확정 스냅샷 보정 전용이며
  누적 포인트를 새로 만들지 않는다. 확정 스냅샷이 없는 기준일은 결측으로 둔다.
- 판정은 `planTossSectorAccumulation` 순수함수가 하며 PR2가 그대로 쓴다.

## MSG-135 보완 2 — 휴장일 주간 거래대금 분모

- ÷5 고정을 쓰지 않는다. 스냅샷 `tradingCalendar`에 1w 구간의 실제 거래일 수·
  날짜·캘린더 근거를 남기고, 모르면 null이다.
- 분모 결정은 `resolveTossSectorMoneyFlowBaseline` 순수함수가 한다: 자체 누적
  일별 스냅샷 5개 이상이면 최근 5일 평균이 주 지표, 그 전에는 1w 누적 ÷ 실제
  거래일 수, 거래일 수를 모르면 `UNAVAILABLE`(추정하지 않음).
