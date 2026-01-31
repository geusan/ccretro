이번 주의 Claude Code 사용을 종합적으로 회고합니다.

## 순서

1. `npx review-claude list-projects --json` 으로 프로젝트 목록을 확인합니다.

2. 사용자에게 어떤 프로젝트를 분석할지 물어봅니다. 또는 $ARGUMENTS로 전달된 프로젝트를 사용합니다.

3. 이번 주 월요일 날짜를 계산하고 `npx review-claude aggregate --project <path> --since <월요일_날짜> --json` 으로 주간 집계 데이터를 수집합니다.

4. JSON 결과를 바탕으로 다음을 분석합니다:

### 주간 요약
- 총 세션 수, 총 사용 시간, 총 토큰, 총 비용
- 일별 사용량 분포 (`dailyBreakdown` 활용 — 어떤 날에 가장 많이/적게 사용했는지)

### 프롬프트 품질 추이
- `avgPQS`와 `pqsTrend` 값을 해석합니다
- `dailyBreakdown`의 일별 PQS 변화를 분석합니다
- `bestSessions`과 `worstSessions`을 비교 분석합니다

### 낭비 분석
- `worstSessions` top 3의 낭비율과 PQS를 분석합니다
- `overallWasteRate`로 주간 전체 낭비율을 평가합니다
- 필요시 `npx review-claude analyze --session <worst_session_id> --json`으로 상세 분석합니다

### 도구 사용 패턴
- `topTools`에서 가장 많이 사용한 도구를 분석합니다
- 비효율적 도구 사용 빈도를 평가합니다
- `overallErrorRate`로 도구 에러율을 평가합니다

### 성장 판단
- 지난주 데이터가 있다면 `npx review-claude aggregate --project <path> --since <지난주_월요일> --json`으로 비교합니다
- PQS, 낭비율, 에러율의 변화를 분석합니다
- `pqsTrend` 기울기를 해석합니다 (양수=개선, 음수=하락)
- "성장 중", "정체", "하락" 중 하나로 판단하고 근거를 제시합니다

### 액션 아이템
- 다음 주에 집중할 개선 포인트 3가지
- 반복되는 작업 패턴이 있다면 슬래시 커맨드나 CLAUDE.md 지침 추가 제안
- 구체적인 프롬프트 개선 예시

5. 결과를 한국어로 정리합니다.
