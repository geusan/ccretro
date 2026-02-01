Analyze a recent session from the current project and provide a retrospective.

## Model Strategy

Use different models for each phase via the Task tool's `model` parameter:
- **Language detection**: `haiku` — detect user's language from prompts
- **Data analysis**: `sonnet` — structured analysis of session data
- **Final retrospective**: `opus` — deep synthesis in user's language

## Steps

1. Run `npx ccretro list-sessions --project "$CWD" --limit 5 --json` to fetch recent sessions. If no results, run `npx ccretro list-projects --json` and use the closest matching project path.

2. Ask the user which session to analyze. Show each session's date, time, message count, and branch.

3. Run these three commands (in parallel if possible):
   - `npx ccretro analyze --session <session_id> --json` — session analysis
   - `npx ccretro coach --session <session_id> --json` — prompt coaching data (PTQS scores, issues, habit patterns)
   - `npx ccretro correction-causes --session <session_id> --json` — correction chain analysis with model prompts

   Keep all raw JSON outputs — they will be used in multiple steps. The correction-causes output includes `prompts.system` and `prompts.user` fields designed for model-based root cause analysis.

   **Token Usage Estimate**: Before proceeding, estimate and display the expected token usage to the user:
   - Measure the combined character count of all three JSON outputs from step 3
   - Estimate input tokens as `characters / 4` (rough approximation)
   - Display a breakdown table:
     ```
     📊 예상 토큰 사용량 (Estimated Token Usage)
     ┌─────────┬──────────────┬──────────────┬──────────┐
     │ Phase   │ Input tokens │ Output tokens│ Model    │
     ├─────────┼──────────────┼──────────────┼──────────┤
     │ Lang    │ ~500         │ ~10          │ Haiku    │
     │ Analyze │ ~<est_in>    │ ~5,000       │ Sonnet   │
     │ Synth   │ ~<est_in×1.3>│ ~6,000       │ Opus     │
     ├─────────┼──────────────┼──────────────┼──────────┤
     │ Total   │ ~<sum>       │ ~11,010      │          │
     └─────────┴──────────────┴──────────────┴──────────┘
     ```
   - For `est_in`: use the JSON character count / 4. For Opus input, multiply by 1.3 (includes sonnet output).
   - Ask the user: "진행할까요? (Proceed?)" — wait for confirmation before continuing.

4. **Run in parallel** (launch both Task calls in a single message):

   **4a. Language Detection** (Task tool, model: `haiku`):
   Provide the agent with all `promptText` values from the session. Ask it to detect the primary language and return ONLY a language code (e.g. "ko", "en", "ja", "es", "zh", "fr", "de"). If mixed, return the dominant language.

   **4b. Data Analysis** (Task tool, model: `sonnet`):
   Provide the agent with the full raw JSON analysis result, coaching JSON, and the correction-causes JSON. Ask it to produce a structured analysis covering:

   ### Prompt Coaching (using coaching JSON)
   - For each turn with PTQS < 50 or structuralPQS < 60:
     - Quote the original prompt
     - List the `issues` from PTQS heuristics (specificity, clarity, scope, context)
     - Draft a concrete rewritten version addressing each issue
     - Reference the `gap` (PQS - PTQS): positive gap means model compensated for weak prompt
   - Analyze `habitPatterns`: which recurring habits hurt prompt quality most?
   - Use `similarPairs` for comparative learning: show how similar prompts led to different outcomes
   - Use `correlation` to assess whether prompt quality predicts execution outcomes in this session
   - Highlight `bestTurns` as examples of what good prompts look like for this user

   ### Correction Cause Analysis (using correction-causes JSON)
   If the correction-causes output contains chains, use the provided `prompts.system` and `prompts.user` to analyze WHY each correction chain occurred. For each chain:
   - Classify the cause (ambiguous_prompt, requirements_changed, model_misunderstood, technical_complexity, scope_creep, missing_context, tool_failure)
   - Assess user contribution (0-100 scale)
   - Provide one actionable suggestion to prevent recurrence
   - Note the chain reliability and analysis unit for context

   Return the cause analysis as a JSON array matching the format specified in the system prompt.

   ### Waste Analysis
   - Examine `waste` section: error retry loops, correction chains, duplicate prompts
   - Cross-reference with correction cause analysis to provide deeper root-cause explanations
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
   - The **raw analyze JSON** from step 3 (so it can reference original data directly)
   - The **raw coaching JSON** from step 3 (PTQS scores, issues, habit patterns, similar pairs)
   - The **correction cause analysis** from step 4b's sonnet output (the cause classifications for each correction chain)
   - The **sonnet analysis** from step 4b (full structured analysis)
   - The **detected language code** from step 4a

   Ask it to synthesize a cohesive, insightful retrospective written entirely in the detected language. The retrospective should:
   - Go beyond restating data — provide genuine insight and actionable wisdom
   - Reference specific prompts and turns from the raw data when making points
   - Connect patterns across turns to identify overarching habits
   - Include a **Prompt Coaching** section with:
     - Top 3 prompts that need improvement (quote original, provide rewrite, explain why)
     - Habit patterns from coaching data with concrete change strategies
     - Best prompt examples from this session as role models
   - Include a **Correction Analysis** section (if correction chains exist) with:
     - Why corrections occurred — cite the classified cause for each chain
     - User vs model attribution (userContribution score)
     - Concrete prevention strategies per cause category
     - Pattern recognition: are the same cause types recurring?
   - Frame improvements constructively with concrete before/after examples
   - Be concise but thorough

6. Present the opus output to the user as the final retrospective.

7. **Token Usage Summary**: After presenting the retrospective, show actual token usage:
   - Display the approximate actual input/output tokens consumed per phase (haiku, sonnet, opus)
   - Compare with the estimate from step 3
   - Format as:
     ```
     📊 실제 토큰 사용량 (Actual Token Usage)
     ┌─────────┬──────────────┬──────────────┬──────────┐
     │ Phase   │ Input tokens │ Output tokens│ Model    │
     ├─────────┼──────────────┼──────────────┼──────────┤
     │ Lang    │ ~<actual>    │ ~<actual>    │ Haiku    │
     │ Analyze │ ~<actual>    │ ~<actual>    │ Sonnet   │
     │ Synth   │ ~<actual>    │ ~<actual>    │ Opus     │
     ├─────────┼──────────────┼──────────────┼──────────┤
     │ Total   │ ~<sum>       │ ~<sum>       │          │
     └─────────┴──────────────┴──────────────┴──────────┘
     예상 대비: <over/under>% (vs estimate)
     ```
   - Estimate actuals by measuring the character count of inputs/outputs you sent/received for each Task agent call (characters / 4).

8. **Optional: Update coaching.md**: Ask the user whether to update coaching.md:
   - "coaching.md를 업데이트할까요? 다음 세션부터 이번 분석 결과가 자동 반영됩니다. (Update coaching.md? Next sessions will automatically benefit from this analysis.)"
   - If the user agrees, run:
     ```
     npx ccretro inject --project "$CWD" --limit 20
     ```
     and confirm that coaching.md has been updated.
   - If the user declines, skip this step.
