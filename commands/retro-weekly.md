Perform a comprehensive weekly retrospective of Claude Code usage.

## Model Strategy

Use different models for each phase via the Task tool's `model` parameter:
- **Language detection**: `haiku` — detect user's language from prompts
- **Data analysis**: `sonnet` — structured analysis of aggregation data
- **Final retrospective**: `opus` — deep synthesis in user's language

## Steps

1. Run `npx retro-claude list-projects --json` to get the project list.

2. Ask the user which project to analyze, or use the project passed via $ARGUMENTS.

3. Calculate this week's Monday date and run these two commands:
   - `npx retro-claude aggregate --project <path> --since <monday_date> --json` — weekly aggregation
   - `npx retro-claude analyze --project <path> --since <monday_date> --limit 5 --json` — recent session details (for language detection and drill-down)

   Keep both raw JSON outputs — they will be used in multiple steps.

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

   ### Growth Assessment
   - If last week's data is available, compare using `npx retro-claude aggregate --project <path> --since <last_monday> --json`
   - Analyze changes in PQS, waste rate, and error rate
   - Interpret `pqsTrend` slope (positive = improving, negative = declining)
   - Classify as "Growing", "Plateau", or "Declining" with evidence

   ### Action Items
   - 3 specific improvement focus areas for next week
   - If recurring patterns found, suggest new slash commands or CLAUDE.md directives
   - Provide concrete prompt improvement examples

   The agent should return its analysis in English (structured data).

5. **Final Retrospective** (Task tool, model: `opus`):
   Provide the agent with ALL of the following:
   - The **raw aggregation JSON** from step 3 (so it can reference original data directly)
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
