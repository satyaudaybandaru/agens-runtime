# Stage 03 — Review

Read `/workspace/WORKFLOW-MAIN.md` first. This stage is for the honest
evaluation and the frozen decision.

## Do

- Compare the result against the plan and the baseline.
- Report per-case and aggregate evidence, not only a headline number.
- Record what evaluator or protocol produced each number.
- State the limitations and the conditions under which the decision would change.
- Freeze the model/artifact and operating rule before opening any restricted
  resource.

## Deliverables

- `REVIEW.md` — evaluation, protocol labels, error analysis, limitations.
- `DECISION.md` — selected artifact, why alternatives lost, and what is frozen.

## Stage questions

Call `stage.complete` after the deliverables pass. agens returns the fixed
questions; answer them with `answer_stage_questions`. The question source is
also mounted at `/workspace/workflows/stages/03-review/QUESTIONS.md`.
