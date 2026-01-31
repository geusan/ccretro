Analyze a recent session from the current project and provide a retrospective.

## Model Strategy

Use different models for each phase via the Task tool's `model` parameter:
- **Language detection**: `haiku` — detect user's language from prompts
- **Data analysis**: `sonnet` — structured analysis of session data
- **Final retrospective**: `opus` — deep synthesis in user's language

## Steps

1. Run `npx retro-claude list-sessions --project "$CWD" --limit 5 --json` to fetch recent sessions. If no results, run `npx retro-claude list-projects --json` and use the closest matching project path.

2. Ask the user which session to analyze. Show each session's date, time, message count, and branch.

3. Run `npx retro-claude analyze --session <session_id> --json` for the selected session. Keep this raw JSON — it will be used in multiple steps.

4. **Run in parallel** (launch both Task calls in a single message):

   **4a. Language Detection** (Task tool, model: `haiku`):
   Provide the agent with all `promptText` values from the session. Ask it to detect the primary language and return ONLY a language code (e.g. "ko", "en", "ja", "es", "zh", "fr", "de"). If mixed, return the dominant language.

   **4b. Data Analysis** (Task tool, model: `sonnet`):
   Provide the agent with the full raw JSON analysis result and ask it to produce a structured analysis covering:

   ### Prompt Quality Analysis
   - Evaluate each turn's `promptText` for **specificity**, **clarity**, and **scope**
   - Combine with `structuralPQS` scores for holistic quality assessment
   - For low-scoring turns, draft a rewritten prompt example

   ### Waste Analysis
   - Examine `waste` section: error retry loops, correction chains, duplicate prompts
   - Infer root cause for each waste event
   - Suggest prevention strategies

   ### Strengths
   - Highlight turns with high PQS scores
   - Point out efficient tool usage patterns
   - Commend high cache hit rate if applicable

   ### Improvement Suggestions
   - Propose up to 3 specific, actionable improvements
   - Draft prompt template examples for similar future tasks

   The agent should return its analysis in English (structured data).

5. **Final Retrospective** (Task tool, model: `opus`):
   Provide the agent with ALL of the following:
   - The **raw JSON** from step 3 (so it can reference original data directly)
   - The **sonnet analysis** from step 4b
   - The **detected language code** from step 4a

   Ask it to synthesize a cohesive, insightful retrospective written entirely in the detected language. The retrospective should:
   - Go beyond restating data — provide genuine insight and actionable wisdom
   - Reference specific prompts and turns from the raw data when making points
   - Connect patterns across turns to identify overarching habits
   - Frame improvements constructively with concrete before/after examples
   - Be concise but thorough

6. Present the opus output to the user as the final retrospective.
