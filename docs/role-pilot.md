# Code scout and Reviewer pilot

Run the pilot in new tasks. Select one role and keep its effective instructions, model, reasoning effort, tools, and authorized workspace fixed for each pair. Use Settings → AgentDeck to preview the effective instructions and identify any owner override. Both arms receive the same task and materials. Add the applicable brief to `scene_agent_start.prompt` for the trial arm. Check the actual child request for the effective role instructions and task text before scoring. Resume the usual brief on the next run to end the pilot.

## Code scout brief

Locate the implementation of `<behavior>` using `<readable paths or symbols>`.

- C1. Identify the entry point.
- C2. Trace one active call path and cite a relevant test.
- C3. Name any unresolved link. Stop when the next agent can open the cited locations and proceed.

## Reviewer brief

Review `<change>` against `<expected behavior>` using `<authorized readable diff or commit range>` and `<relevant files>`.

- C1. Verify the current change is readable. If it is unavailable, state the remaining review scope.
- C2. Trace reachable effects and report each actionable defect with its location, trigger, and impact.
- C3. State unchecked areas and missing material.

In both prompts, ask for a short readable conclusion and one evidence entry per finding. Use the existing `agentdeck-result-v1` `coverage` field to link each criterion ID to its evidence or gap. Follow the exact output format when the task requires one. Review the result after native completion through `scene_agent_result` or the task panel.

## Paired evaluation

Compare the usual and pilot briefs on a fixed set covering simple lookup, cross-module review, and unavailable evidence. Define expected evidence and critical errors before running. Keep the rubric fixed and retain partial and failed attempts. Record correctness, missed criteria, rework, notice length, parent plus child usage, and elapsed time. Expand the pilot if reviewed pairs show fewer missed criteria or less rework without additional correctness or authorization failures. Compare model or effort changes separately with the brief fixed and one variable changed at a time. A comparison against native delegation requires a strong native general-agent baseline with equivalent instructions.
