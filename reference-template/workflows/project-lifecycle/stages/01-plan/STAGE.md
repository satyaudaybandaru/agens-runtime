# Stage 01 — Plan

Read `/workspace/WORKFLOW-MAIN.md` first.

## Do

- Restate the problem, the user, and the decision the project supports.
- List the options you considered and the references that justify the approach.
- Define what would falsify the plan.
- Keep the plan small enough to execute in the budget.

## Deliverables

- `PLAN.md` — question, constraints, options, method, expected evidence, risks.
- `REFERENCES.md` — links, papers, docs, or measurements you relied on.

## Stage questions

Call `stage.complete` after the deliverables pass. agens returns the fixed
questions; answer them with `answer_stage_questions`. The question source is
also mounted at `/workspace/workflows/stages/01-plan/QUESTIONS.md`.
