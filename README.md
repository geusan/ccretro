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
                   ┌──────────┐             │
                   │ CLI /    │◀────────────┘
                   │ Commands │  SQL 집계
                   └──────────┘
```

### 디렉터리 구조

```
src/
├── parser/                  # JSONL 파싱, 프로젝트 탐색
│   ├── project-discovery.ts   # ~/.claude/projects/ 스캔
│   ├── session-reader.ts      # JSONL 스트리밍 파서
│   └── session-types.ts       # 레코드 타입 정의
├── analysis/                # 분석 엔진
│   ├── turn-builder.ts        # 레코드 → 턴 집계
│   ├── session-analyzer.ts    # PQS 계산, 세션 분석
│   ├── waste-detector.ts      # 낭비 패턴 탐지
│   ├── session-pattern-analyzer.ts  # 세션 내 PQS 패턴 분류
│   └── project-aggregator.ts  # SQL 기반 프로젝트 집계
├── cache/                   # SQLite 캐시 레이어
│   ├── db.ts                  # DB 초기화, 영속화
│   ├── schema.ts              # 테이블 스키마, 마이그레이션
│   └── cache-manager.ts       # 동기화, 조회, 통계
├── utils/
│   └── cost.ts                # 모델별 비용 계산
└── cli.ts                   # CLI 엔트리포인트
```

### 캐시 전략

- **저장 위치**: `~/.claude/review-claude.db` (sql.js WASM, 네이티브 빌드 불필요)
- **무효화**: 파일 mtime + size 비교로 변경 감지
- **성능**: 459세션 재동기화 ~0.12초 (캐시 히트 시)
- **스키마 버전**: SQLite `PRAGMA user_version`으로 마이그레이션 관리

## 의존성

| 패키지 | 용도 |
|--------|------|
| [sql.js](https://github.com/sql-js/sql.js) | SQLite WASM — 네이티브 빌드 없이 크로스 플랫폼 동작 |
| [zod](https://github.com/colinhacks/zod) | 스키마 검증 |

## 라이선스

MIT
