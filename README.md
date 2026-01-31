# retro-claude

Claude Code 사용 패턴을 분석하고 프롬프트 품질을 회고하는 CLI 도구.

`~/.claude/projects/` 의 JSONL 세션 로그를 파싱하여 턴별 PQS(Prompt Quality Score), 낭비 탐지, 비용 추적, 패턴 분류를 수행한다. 분석 결과는 SQLite(sql.js WASM)에 캐싱되어 반복 실행 시 즉시 응답한다.

## 설치

```bash
# 의존성 설치 및 빌드
pnpm install
pnpm build

# 글로벌 링크 (npx retro-claude 로 사용)
pnpm link --global
```

### 슬래시 커맨드 설치

Claude Code에서 `/retro`, `/retro-weekly` 커맨드를 사용하려면 `commands/` 디렉터리를 복사한다:

```bash
cp commands/*.md ~/.claude/commands/
```

## CLI 사용법

```
retro-claude <command> [options]
```

### 프로젝트 탐색

```bash
# 모든 Claude Code 프로젝트 목록
retro-claude list-projects
retro-claude list-projects --json --limit 10

# 프로젝트별 세션 목록
retro-claude list-sessions --project /path/to/project
retro-claude list-sessions --project /path/to/project --since 2025-01-27 --limit 5 --json
```

### 세션 분석

```bash
# 단일 세션 분석
retro-claude analyze --session <session-id> --json

# 프로젝트 최근 세션 일괄 분석
retro-claude analyze --project /path/to/project --since 2025-01-27 --limit 10

# 캐시 우회 (JSONL 재파싱)
retro-claude analyze --project /path/to/project --no-cache
```

### 패턴 탐지

세션 내 PQS 변화 패턴을 분류한다 (stable, warmup, fatigue, volatile, recovery, crash, mixed).

```bash
retro-claude patterns --session <session-id> --json
retro-claude patterns --project /path/to/project --since 2025-01-27
```

### 프로젝트 집계

```bash
# 캐시 동기화
retro-claude sync --project /path/to/project

# 프로젝트 전체 통계 (일별 분류, PQS 추이, top tools, best/worst 세션)
retro-claude aggregate --project /path/to/project --since 2025-01-27 --json
```

### 웹 대시보드

로컬 웹 서버를 실행하여 브라우저에서 분석 결과를 시각적으로 확인한다.

```bash
retro-claude serve                          # http://127.0.0.1:3000
retro-claude serve --port 8080 --host 0.0.0.0
```

**페이지 구성**:

| 페이지 | URL | 내용 |
|--------|-----|------|
| 대시보드 | `/` | 프로젝트 목록, Avg PQS, 비용, PQS 트렌드 |
| 프로젝트 상세 | `/project/:name` | 세션 테이블, 일별 PQS/세션 수 차트 (uPlot), Top Tools |
| 세션 드릴다운 | `/session/:id` | 메타데이터, 턴별 PQS 차트 + MA(5), 위상 분할, PQS dip/recovery, 낭비 리포트 |

JSON API도 `/api/projects`, `/api/sessions`, `/api/session/:id`, `/api/aggregate` 경로로 제공한다.

- GitHub 다크 테마 UI (인라인 CSS, 외부 의존성 없음)
- [uPlot](https://github.com/leeoniya/uPlot) CDN으로 경량 차트 렌더링 (~35KB)
- localhost 바인딩으로 외부 접근 차단

### 캐시 관리

```bash
retro-claude cache-status        # DB 경로, 크기, 세션/턴/도구 수
retro-claude cache-clear         # 캐시 전체 삭제
```

## 슬래시 커맨드

Claude Code 내에서 대화형으로 회고를 수행한다. 멀티 모델 파이프라인으로 동작한다:

| 커맨드 | 설명 |
|--------|------|
| `/retro` | 단일 세션 회고 — 턴별 프롬프트 품질 평가, 낭비 분석, 개선 제안 |
| `/retro-weekly` | 주간 종합 회고 — 일별 사용량, PQS 추이, 성장/정체 판단, 액션 아이템 |

### 모델 파이프라인

```
Haiku (언어 감지) ──┐
                     ├──→ Opus (최종 회고 합성)
Sonnet (데이터 분석) ─┘
```

- **Haiku**: 사용자 프롬프트에서 주 사용 언어 감지
- **Sonnet**: 구조화된 데이터 분석 (PQS, 낭비, 도구 사용, 성장 평가)
- **Opus**: 원본 데이터 + Sonnet 분석을 종합하여 감지된 언어로 회고 작성

Haiku와 Sonnet은 병렬 실행되어 지연 시간을 최소화한다.

## 핵심 지표

### PQS (Prompt Quality Score)

턴별 프롬프트 품질을 0–100으로 평가한다. 4개 컴포넌트의 합산:

| 컴포넌트 | 범위 | 설명 |
|----------|------|------|
| First-attempt success | 0–25 | 첫 시도에 성공했는가 (에러 재시도 없음) |
| Token efficiency | 0–25 | 토큰 사용 대비 결과 효율 |
| Error avoidance | 0–25 | 도구 에러 발생 빈도 |
| Completion | 0–25 | 작업 완료 신호 (end_turn 등) |

### 낭비 탐지

| 유형 | 설명 |
|------|------|
| Error retry loops | 동일 도구 에러 반복 (≥3회) |
| Correction chains | 사용자가 직전 결과를 수정 요청 |
| Duplicate prompts | 유사 프롬프트 반복 (trigram Jaccard > 0.7) |
| Inefficient tools | Bash로 파일 읽기 등 비효율적 도구 사용 |

### 세션 패턴

| 패턴 | 조건 |
|------|------|
| `stable` | 표준편차 < 8, 유의미한 PQS 급락 없음 |
| `warmup` | 초반 PQS가 중후반보다 ≥8 낮음 |
| `fatigue` | 후반 PQS가 초중반보다 ≥8 낮음 |
| `volatile` | 전체 표준편차 ≥ 15 |
| `recovery` | PQS 급락이 있지만 3턴 내 회복 |
| `crash` | 후반부 급락 후 미회복 |
| `mixed` | 위 패턴에 해당하지 않음 |

### 턴 V2 메타데이터

턴별로 수집되는 확장 메타데이터:

| 필드 | 설명 |
|------|------|
| `toolCallCount` | 턴 내 총 도구 호출 횟수 |
| `toolResultSize` | 도구 결과 합산 크기 (bytes) |
| `thinkingUsed` | thinking block 사용 여부 |
| `textBlockCount` | 응답 내 텍스트 블록 수 |
| `apiErrors` | API 에러 발생 횟수 |
| `hadCompaction` | 컨텍스트 컴팩션 발생 여부 |
| `wasFollowedByCorrection` | 직후 수정 요청 여부 |
| `cwd` | 턴 시작 시 작업 디렉터리 |
| `timeGapSeconds` | 이전 턴과의 시간 간격 |
| `contextTokens` / `contextRatio` | 컨텍스트 토큰 수 및 비율 |

### 크로스-세션 분석

프로젝트 단위로 세션 간 통계를 자동 계산한다 (`syncProject` 시 백필):

| 분석 | 저장 위치 | 설명 |
|------|-----------|------|
| EWMA | `project_analytics` | PQS 지수이동평균 (α=0.3). 최근 세션에 가중치를 두어 성장/정체 추적 |
| Z-Score 이상치 | `session_anomalies` | \|z\| ≥ 2.5인 세션 플래그 (최소 10세션). PQS 양방향, waste/error 상향만 탐지 |
| 주간 스냅샷 | `weekly_snapshots` | ISO 주 단위 집계 (PQS, waste, error, 비용, 시간, 패턴 분포 JSON) |
| 세션 패턴 캐싱 | `sessions.session_pattern` | 패턴 분류 결과를 DB에 캐싱하여 재계산 방지 |

## 아키텍처

```
~/.claude/projects/**/*.jsonl
        │
        ▼
   ┌─────────┐     ┌──────────┐     ┌───────────────┐
   │ Parser  │────▶│ Analyzer │────▶│ Cache (SQLite) │
   │ JSONL → │     │ PQS,     │     │ sql.js WASM    │
   │ Records │     │ Waste,   │     │ ~/.claude/     │
   └─────────┘     │ Patterns │     │ review-claude  │
                   └──────────┘     │ .db            │
                        │           └───────┬────────┘
                        ▼                   │
                ┌───────────────┐           │
                │ CLI / Slash   │◀──────────┘
                │ Commands /    │  SQL 집계
                │ Web Dashboard │
                └───────────────┘
```

### 디렉터리 구조

```
src/
├── parser/                  # JSONL 파싱, 프로젝트 탐색
│   ├── project-discovery.ts   # ~/.claude/projects/ 스캔
│   ├── session-reader.ts      # JSONL 스트리밍 파서
│   └── session-types.ts       # 레코드 타입 정의
├── analysis/                # 분석 엔진
│   ├── turn-builder.ts        # 레코드 → 턴 집계 (V2 메타데이터 포함)
│   ├── session-analyzer.ts    # PQS 계산, 세션 분석
│   ├── waste-detector.ts      # 낭비 패턴 탐지
│   ├── session-pattern-analyzer.ts  # 세션 내 PQS 패턴 분류 (dip/recovery/phase/cluster)
│   └── project-aggregator.ts  # SQL 기반 프로젝트 집계
├── cache/                   # SQLite 캐시 레이어
│   ├── db.ts                  # DB 초기화, 영속화
│   ├── schema.ts              # 테이블 스키마 v5, 마이그레이션
│   └── cache-manager.ts       # 동기화, 조회, 통계, 크로스-세션 백필
├── server/                  # 로컬 웹 대시보드
│   ├── http-server.ts         # node:http 라우팅, 서버 시작
│   ├── templates.ts           # HTML 템플릿 (GitHub 다크 테마, uPlot 차트)
│   └── api.ts                 # JSON API 핸들러
├── utils/
│   └── cost.ts                # 모델별 비용 계산
└── cli.ts                   # CLI 엔트리포인트
```

### DB 스키마 (v5)

```
session_files          세션 파일 메타데이터 (mtime/size 기반 변경 감지)
sessions               세션 요약 (PQS, waste, error, cost, pattern)
turns                  턴별 상세 (PQS 컴포넌트, V2 메타데이터, 컨텍스트)
tool_uses              도구 사용 기록 (이름, 에러 여부)
project_analytics      프로젝트 통계 (EWMA, mean/stddev)
session_anomalies      이상치 플래그 (z-score)
weekly_snapshots       주간 스냅샷 (집계 + 패턴 분포)
```

### 캐시 전략

- **저장 위치**: `~/.claude/review-claude.db` (sql.js WASM, 네이티브 빌드 불필요)
- **무효화**: 파일 mtime + size 비교로 변경 감지
- **성능**: 459세션 재동기화 ~0.12초 (캐시 히트 시)
- **스키마 버전**: SQLite `PRAGMA user_version`으로 마이그레이션 관리 (현재 v5)
- **백필**: `syncProject()` 완료 후 패턴 분류 → EWMA/통계 → z-score → 주간 스냅샷 자동 계산

## 의존성

| 패키지 | 용도 |
|--------|------|
| [sql.js](https://github.com/sql-js/sql.js) | SQLite WASM — 네이티브 빌드 없이 크로스 플랫폼 동작 |
| [zod](https://github.com/colinhacks/zod) | 스키마 검증 |

## 라이선스

MIT
