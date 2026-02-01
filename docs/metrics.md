# Metrics & Scoring Methodology

This document explains every metric ccretro computes, how each score is calculated, and how to use them in weekly retrospectives.

## Table of Contents

- [Core Scores](#core-scores)
  - [PQS — Prompt Quality Score](#pqs--prompt-quality-score)
  - [Normalized PQS](#normalized-pqs)
  - [PTQS — Prompt Text Quality Score](#ptqs--prompt-text-quality-score)
  - [Composite PQS](#composite-pqs)
- [Efficiency Metrics](#efficiency-metrics)
  - [Iteration Ratio](#iteration-ratio)
  - [Waste Rate](#waste-rate)
  - [Context Budget Score](#context-budget-score)
- [Waste Detection](#waste-detection)
  - [Error Retry Loops](#error-retry-loops)
  - [Correction Events](#correction-events)
  - [Duplicate Prompts](#duplicate-prompts)
  - [Inefficient Tool Use](#inefficient-tool-use)
- [Anti-Patterns](#anti-patterns)
- [Correction Chain Analysis](#correction-chain-analysis)
- [Session Patterns](#session-patterns)
- [Cross-Session Analytics](#cross-session-analytics)
  - [EWMA Trend](#ewma-trend)
  - [Z-Score Anomaly Detection](#z-score-anomaly-detection)
  - [Weekly Comparison](#weekly-comparison)
- [Actionable Feedback](#actionable-feedback)
- [How to Use These Metrics in Retrospectives](#how-to-use-these-metrics-in-retrospectives)

---

## Core Scores

### PQS — Prompt Quality Score

**Range:** 0–100
**What it measures:** How well a prompt led to successful execution — did the model complete the task without errors, corrections, or wasted tool calls?

PQS is a **structural/outcome score**. It doesn't evaluate the prompt text itself; it measures what happened after you sent it.

**Components:**

| Component | Weight | What it captures |
|-----------|--------|------------------|
| **First-Attempt Success** | 0–30 | No corrections needed → 30. One correction → 18. Multiple → 0. |
| **Scope Efficiency** | 0–25 | Tool success rate + conciseness. Fewer tools with no errors → higher. |
| **Error Avoidance** | 0–30 | Zero tool errors → 30. One error → 18. Multiple → 0. |
| **Completion** | 0–15 | Clean `end_turn` stop → 15. Tool use with no errors → 10. Followed by correction → 3. |

**Interpretation:**
- **80–100:** Prompt was clear enough that the model executed cleanly.
- **60–79:** Minor friction — one error or correction.
- **40–59:** Significant rework required. The prompt likely lacked specificity or context.
- **0–39:** Multiple failures. Consider whether the task should have been broken into smaller steps.

### Normalized PQS

**Range:** 0–200+ (100 = meeting expectations)
**What it measures:** PQS adjusted for prompt category. A debugging prompt scoring 55 isn't the same as a generation prompt scoring 55 — debugging is inherently harder.

**Formula:** `(structuralPQS / categoryBaseline) * 100`

**Category baselines:**

| Category | Baseline | Why |
|----------|----------|-----|
| Exploration | 85 | Read-only, low error risk |
| Continuation | 82 | Short and simple follow-ups |
| Review | 80 | Read-only |
| Generation | 72 | Many tool calls, moderate complexity |
| Refactor | 65 | Complex changes, some errors expected |
| Debugging | 55 | Errors and corrections are inherent |
| Correction | 48 | First-attempt success is low by definition |
| Other | 70 | Default |

**Interpretation:**
- **>110:** You're performing above expectations for this type of prompt.
- **90–110:** Normal range. Meeting baseline.
- **<90:** Below expectations. The prompt could have been better even for its category.

### PTQS — Prompt Text Quality Score

**Range:** 0–100
**What it measures:** The quality of the prompt text *itself*, independent of execution outcome. Evaluates whether the prompt gives the model enough information to succeed.

**Components:**

| Component | Weight | Scoring criteria |
|-----------|--------|------------------|
| **Specificity** | 0–30 | File paths (+10 each, max 15), function identifiers (+5 each, max 10), error messages (+10), concrete refs like URLs/commit hashes (+5) |
| **Clarity** | 0–30 | Length sweet spot 20–300 chars (+10), 1–3 sentences (+10), low ambiguous pronoun ratio (+5), verb+object structure (+5) |
| **Scope** | 0–25 | Single request → 25. Two requests → 17. Three+ → 8. Broad scope patterns ("all files") → additional -8 penalty |
| **Context Provision** | 0–15 | Code blocks (+5), @file mentions (+5), situational context like "when/after/before" (+5) |

**Context-aware adjustments:**
- Continuation prompts after active work: short text is valid (clarity bonus +15).
- Correction prompts: narrow scope is expected (scope bonus +10).
- First turn with no context: informational tip added.
- Near-duplicate of previous prompt (Jaccard >0.7): specificity penalty -5.

**Detected issues:**

| Issue | Severity | Trigger |
|-------|----------|---------|
| `no_file_ref` | medium | No file path or @mention in prompt |
| `too_short` | high | Prompt under 15 characters |
| `overloaded_scope` | high | 3+ distinct requests in one prompt |
| `vague_target` | medium | Broad scope words ("all files", etc.) |
| `missing_context` | high | Debug-related prompt with no error message or context |
| `ambiguous_pronoun` | low | High ratio of "it/this/that" style pronouns |
| `first_turn_tip` | low | First turn with zero context provision |
| `repeated_prompt` | medium | >70% similarity to previous prompt |

**PQS vs PTQS — what's the difference?**

| | PQS | PTQS |
|---|---|---|
| Measures | Execution outcome | Prompt text quality |
| Depends on model behavior | Yes | No |
| A short "continue" can score high | Yes (if it succeeds) | Only with context adjustment |
| Useful for | Identifying which turns went wrong | Learning to write better prompts |

When PQS is high but PTQS is low, you got lucky — the model understood a vague prompt. When PTQS is high but PQS is low, the model struggled despite a clear prompt (technical complexity or model limitation).

### Composite PQS

**Range:** 0–100
**What it measures:** A blended score combining structural PQS with optional LLM-based evaluation (enabled via `--llm` flag).

The LLM evaluator scores each turn on four dimensions:
- **Effectiveness** (0–100): Did the prompt achieve its goal?
- **Context sufficiency** (0–100): Did it provide enough info?
- **Scope appropriateness** (0–100): Was scope well-defined?
- **Outcome attribution** (0–100): How much did the prompt (vs model) determine the outcome?

**Blending weights** vary by confidence level:

| Confidence | LLM weight | Structural weight |
|------------|------------|-------------------|
| High | 0.6 | 0.4 |
| Medium | 0.4 | 0.6 |
| Low | 0.2 | 0.8 |
| Uncertain | 0.0 | 1.0 |

---

## Efficiency Metrics

### Iteration Ratio

**Range:** 0.0–1.0
**Formula:** `(totalTurns - correctionTurns - duplicateTurns) / totalTurns`

Measures how many of your turns were *productive* vs spent on corrections or retries.

| Value | Meaning |
|-------|---------|
| **1.0** | Every turn was productive |
| **0.8–0.9** | Minor corrections, normal |
| **0.5–0.7** | Significant rework — prompts need improvement |
| **<0.5** | More than half your turns were corrections or retries |

### Waste Rate

**Range:** 0.0–1.0
**Formula:** `totalWasteTokens / totalOutputTokens`

The fraction of output tokens spent on wasted work. Waste sources:
1. **Error retry loops** — tokens from repeated failed tool calls
2. **Corrections** — output tokens of turns that were subsequently corrected
3. **Duplicate prompts** — output tokens of the redundant (later) turn
4. **Inefficient tools** — proportional tokens for Bash(cat) instead of Read, etc.
5. **Context compaction** — output tokens of turns where compaction occurred
6. **Anti-pattern overhead** — additional waste from detected anti-patterns

### Context Budget Score

**Range:** 0–100
**What it measures:** How efficiently you used the context window.

**Scoring:**
- Starts at 100
- **-20** per compaction event (major efficiency loss)
- **-N** if peak context ratio exceeded 80% (proportional to overshoot)
- **+up to 10** if many productive turns completed before compaction

**Related metrics:**
- **Peak context ratio**: highest `contextTokens / contextWindow` observed in the session.
- **Avg context growth per turn**: average token increase between consecutive turns.
- **Estimated turns remaining**: `(contextWindow - lastContextTokens) / avgGrowth`.

---

## Waste Detection

### Error Retry Loops

Detected when the same tool is called consecutively with errors 2+ times within a single turn. Each retry wastes approximately `outputTokens / toolCallCount` tokens.

### Correction Events

A correction is detected when:
1. The next turn arrives within 60 seconds, **and**
2. The next prompt contains correction keywords ("no", "wrong", "instead", "actually", "try again", "revert", etc.)

The *corrected* turn's output tokens are counted as waste.

### Duplicate Prompts

Two prompts with trigram Jaccard similarity >0.7 are flagged as duplicates. The later prompt's output tokens are counted as waste.

**Trigram Jaccard similarity:** both prompts are broken into character trigrams (3-char sliding windows), then `|intersection| / |union|` is computed. A value of 0.7 means 70% of trigrams are shared.

### Inefficient Tool Use

Flags when the model uses Bash for operations that have dedicated, more efficient tools:

| Detected pattern | Suggested replacement |
|-----------------|----------------------|
| `Bash(cat ...)` | Read tool |
| `Bash(grep ...)` | Grep tool |
| `Bash(find ...)` | Glob tool |
| `Bash(head ...)` | Read with offset/limit |
| `Bash(tail ...)` | Read with offset/limit |

---

## Anti-Patterns

Five inefficiency patterns are detected automatically:

### Shotgun Debugging
**Trigger:** 3+ correction events within a 5-turn window.
**Severity:** High
**Waste:** 50% of output tokens from correction turns.
**Meaning:** You're guessing instead of debugging systematically. Read the error message, form a hypothesis, and provide specific fix instructions.

### Context Stuffing
**Trigger:** A single turn's tool result size exceeds 30% of the context window.
**Severity:** High (>50%) or Medium (30–50%)
**Meaning:** Loading entire files fills up context fast, leading to compaction. Use Read with offset/limit to read only the relevant sections.

### Premature Session
**Trigger:** Session has 3 or fewer turns, with errors or very low output (<500 tokens).
**Severity:** Low
**Meaning:** Session initialization has a fixed cost. Very short sessions with errors suggest the task wasn't planned before starting.

### Blind Retry
**Trigger:** A near-identical prompt (>80% similarity) sent within 2 turns after a turn with errors.
**Severity:** Medium
**Meaning:** Repeating the same prompt after failure rarely works. Include the error message and try a different approach.

### Model Mismatch
**Trigger:** An expensive model (Opus) used for a simple task — exploration, review, or continuation patterns with 3 or fewer tool calls and under 2000 output tokens.
**Severity:** Low
**Meaning:** Sonnet is ~5x cheaper and handles simple lookups, reviews, and continuations just as well.

---

## Correction Chain Analysis

Beyond detecting *that* a correction happened, ccretro analyzes *why* by building correction chains — sequences of turns where one prompt triggers corrections.

### Chain Structure
- **Origin turn**: the prompt that led to an unsatisfactory result.
- **Correction turns**: subsequent turns that fix or redirect.
- **Resolution turn**: the turn where the chain resolves (if it does).

### Reliability Score

Each chain is scored for reliability (0–1) based on five weighted factors:

| Factor | Weight | What it measures |
|--------|--------|------------------|
| Keyword strength | 0.20 | Strong/moderate/weak correction signals |
| Temporal proximity | 0.15 | Time gap between origin and correction |
| Semantic coherence | 0.20 | Trigram Jaccard similarity between prompts |
| Tool/file overlap | 0.20 | Shared tools and file paths |
| Resolution signal | 0.10 | Whether the chain resolved |

### Cause Categories

| Cause | User contribution | Meaning |
|-------|-------------------|---------|
| `ambiguous_prompt` | 60–80% | Prompt was genuinely unclear |
| `missing_context` | 60–80% | Critical info omitted |
| `requirements_changed` | 70–90% | User changed their mind |
| `scope_creep` | 60–80% | Too many things in one prompt |
| `model_misunderstood` | 10–30% | Clear prompt, model missed it |
| `technical_complexity` | 30–50% | Task required iteration |
| `tool_failure` | 10–30% | Right approach, tool failed |

---

## Session Patterns

ccretro classifies each session into one of seven PQS trajectory patterns using 5-turn moving averages:

| Pattern | Shape | What it indicates |
|---------|-------|-------------------|
| **Stable** | Flat, low variance | Consistent performance throughout |
| **Warmup** | Low start, improving | Took a few turns to get oriented — consider providing more context upfront |
| **Fatigue** | High start, declining | Quality dropped over time — consider splitting into shorter sessions |
| **Volatile** | High variance throughout | Unpredictable quality — may indicate task-switching or unclear requirements |
| **Recovery** | Dip then bounce back | Recovered from a rough patch |
| **Crash** | Sharp terminal decline | Session ended poorly — likely hit a wall |
| **Mixed** | None of the above | Complex pattern, no single dominant trend |

### Phase Segmentation

Sessions are divided into three equal phases (early/mid/late). Each phase tracks:
- Average PQS, min/max, standard deviation
- Category distribution (what types of prompts dominated)
- Correction density

### Dip Detection

A "dip" is a sudden PQS drop of 15+ points between consecutive turns. For each dip, ccretro infers the reason:
- Which PQS component dropped most
- Time gap, compaction, tool errors, or topic change as evidence
- Recovery tracking: how many turns until PQS returned to pre-dip level

---

## Cross-Session Analytics

### EWMA Trend

**Exponential Weighted Moving Average** tracks your PQS trend across sessions.

- **Alpha:** 0.3 (recent sessions weighted more heavily)
- **Current EWMA** vs **historical mean** shows whether you're improving or declining.

### Z-Score Anomaly Detection

Each session's PQS, waste rate, and error rate are compared to project-wide mean/stddev. Sessions with |z-score| > 2.5 are flagged as anomalies.

**Severity levels:**
- **High:** z-score > 3.0 or anomaly in 2+ dimensions
- **Moderate:** z-score 2.5–3.0 in one dimension

### Weekly Comparison

Compares this week vs last week across:
- Average PQS (delta)
- Waste rate (delta)
- Error rate (delta)
- Cost (delta)
- Session count (delta)

Growth assessment: **Growing** (PQS up + waste down), **Plateau** (stable), **Declining** (PQS down or waste up).

---

## Actionable Feedback

Instead of abstract scores, ccretro converts analysis into concrete savings estimates in **dollars and turns**:

| Category | How savings are estimated |
|----------|--------------------------|
| **Split session** | Output tokens regenerated after compaction, priced at model rate |
| **Avoid retries** | Output tokens wasted on corrections + duplicate prompts |
| **Reduce context** | Input token excess from context stuffing, priced at model rate |
| **Switch model** | Price difference between Opus and Sonnet for simple tasks |
| **Improve prompt** | Tokens wasted in shotgun debugging patterns |

Actions are ranked by estimated dollar savings, highest first.

---

## How to Use These Metrics in Retrospectives

### Weekly Ritual (`/retro-weekly`)

1. **Check EWMA trend** — is your PQS moving up, flat, or down? A rising EWMA means your prompting habits are improving.

2. **Review waste rate** — a high waste rate (>15%) means a significant portion of spending went to corrections and retries. The actionable feedback tells you exactly where.

3. **Look at anti-patterns** — recurring anti-patterns (especially shotgun debugging and context stuffing) are the highest-leverage habits to fix.

4. **Study anomalous sessions** — z-score outliers are worth investigating. A very low PQS session may reveal a new failure mode. A very high PQS session may reveal a technique worth repeating.

5. **Act on recommendations** — if ccretro detects repeated prompt patterns, consider creating slash commands to standardize them.

### Per-Session Review (`/retro`)

1. **Find the worst turns** (PQS < 60) — read the prompt text. Was it vague? Missing context? Overloaded?

2. **Check PTQS vs PQS gap** — a large gap (PTQS high, PQS low) suggests model limitations. A reverse gap (PQS high, PTQS low) means you got lucky.

3. **Review correction chains** — the cause category tells you whether *you* or the *model* was responsible. Focus on causes where user contribution is high.

4. **Check the session pattern** — fatigue patterns suggest shorter sessions. Warmup patterns suggest better first-turn context.

### Key Signals for Improvement

| Signal | What to do |
|--------|------------|
| Iteration ratio < 0.7 | You're spending 30%+ of turns on corrections. Be more specific upfront. |
| Waste rate > 20% | Review the top action items — likely compaction or retry waste. |
| Recurring `no_file_ref` issues | Start including file paths or @mentions in every prompt. |
| Frequent `overloaded_scope` | One task per prompt. Split multi-step requests. |
| Warmup pattern | Provide full context in the first turn — goal, files, constraints. |
| Fatigue pattern | Split sessions at 15–20 turns. Start fresh before quality drops. |
| Context budget < 60 | Use Read with offset/limit. Avoid loading entire large files. |
