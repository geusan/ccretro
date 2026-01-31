Perform a comprehensive weekly retrospective of Claude Code usage.

## Model Strategy

Use different models for each phase via the Task tool's `model` parameter:
- **Language detection**: `haiku` — detect user's language from prompts
- **Data analysis**: `sonnet` — structured analysis of aggregation data
- **Final retrospective**: `opus` — deep synthesis in user's language

## Steps

1. Run `npx retro-claude list-projects --json` to get the project list.

2. Ask the user which project to analyze, or use the project passed via $ARGUMENTS.

3. Calculate this week's Monday date and run these three commands:
   - `npx retro-claude aggregate --project <path> --since <monday_date> --json` — weekly aggregation (includes `crossSessionAnalytics` with EWMA, anomalies, weekly comparison, pattern distribution)
   - `npx retro-claude analyze --project <path> --since <monday_date> --limit 5 --json` — recent session details (for language detection and drill-down)
   - `npx retro-claude anomalies --project <path> --json` — cross-session anomaly analysis (z-score outliers, EWMA trend, weekly snapshots)

   Keep all raw JSON outputs — they will be used in multiple steps.

4. **Run in parallel** (launch both Task calls in a single message):

   **4a. Language Detection** (Task tool, model: `haiku`):
   Provide the agent with `promptText` values from the recent session details (step 3). Ask it to return ONLY a language code (e.g. "ko", "en", "ja", "es", "zh", "fr", "de"). If mixed, return the dominant language.

   **4b. Data Analysis** (Task tool, model: `sonnet`):
   Provide the agent with the full aggregation JSON and ask it to produce a structured analysis covering:

   ### Weekly Summary
   - Total sessions, duration, tokens, cost
   - Daily usage distribution from `dailyBreakdown` — identify heaviest and lightest days

   ### Prompt Quality Trends
   - Interpret `avgPQS` and `pqsTrend` values
   - Analyze daily PQS changes from `dailyBreakdown`
   - Compare `bestSessions` vs `worstSessions`

   ### Waste Analysis
   - Analyze top 3 `worstSessions` by waste rate and PQS
   - Evaluate overall weekly waste rate via `overallWasteRate`
   - If a session has notably high waste, drill in with `npx retro-claude analyze --session <id> --json`

   ### Tool Usage Patterns
   - Analyze most-used tools from `topTools`
   - Evaluate frequency of inefficient tool usage
   - Assess tool error rate via `overallErrorRate`

   ### Cross-Session Analytics (from `crossSessionAnalytics` in aggregation JSON and anomalies output)
   - Interpret EWMA PQS trend: current vs mean, direction of change
   - Analyze anomalous sessions: what types of anomalies (pqs, waste, error), severity, patterns
   - Weekly comparison: interpret deltas between this week and last week
   - Pattern distribution: which session patterns dominate, is stable ratio increasing?
   - If anomalous sessions found, drill in with `npx retro-claude analyze --session <id> --json`

   ### Growth Assessment
   - Use `crossSessionAnalytics.weeklyComparison` deltas for week-over-week comparison
   - If no weekly comparison, use `pqsTrend` slope (positive = improving, negative = declining)
   - Analyze EWMA direction relative to mean (above mean = healthy, below = concerning)
   - Classify as "Growing", "Plateau", or "Declining" with evidence from both EWMA and weekly deltas

   ### Action Items
   - 3 specific improvement focus areas for next week
   - If recurring patterns found (e.g. high fatigue/crash ratio), suggest session management strategies
   - If anomalous sessions found, suggest specific remediation
   - If recurring patterns found, suggest new slash commands or CLAUDE.md directives
   - Provide concrete prompt improvement examples

   The agent should return its analysis in English (structured data).

5. **Final Retrospective** (Task tool, model: `opus`):
   Provide the agent with ALL of the following:
   - The **raw aggregation JSON** from step 3 (includes `crossSessionAnalytics` with EWMA, anomalies, weekly comparison)
   - The **anomalies JSON** from step 3 (detailed cross-session analysis)
   - The **sonnet analysis** from step 4b
   - The **detected language code** from step 4a

   Ask it to synthesize a cohesive, insightful weekly retrospective written entirely in the detected language. The retrospective should:
   - Go beyond restating data — provide genuine insight and actionable wisdom
   - Reference specific numbers and sessions from the raw data when making points
   - Identify week-over-week trends and connect them to habits
   - Frame the growth assessment with nuance (not just labels)
   - Make action items specific enough to follow immediately
   - Be concise but thorough

6. Present the opus output to the user as the final weekly retrospective.
