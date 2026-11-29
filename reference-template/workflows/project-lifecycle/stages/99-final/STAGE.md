# Stage 99 — Final deliverables

This is the final stage. agens copies its deliverables into the delivery pack
after reviewer approval.

## Do

- Re-read the original request and confirm every part is addressed.
- Assemble the hand-off: README, delivery notes, and the frozen decision.
- State what is delivered, what is not, and the next levers.
- Do not include secrets, host-only paths, or data that cannot be redistributed.

## Deliverables

- `README.md` — what this is, how to run it, and the final result.
- `DELIVERY.md` — what is included, what is excluded, and known limits.

## Stage questions

Call `stage.complete` after the deliverables pass. agens returns the fixed
questions; answer them with `answer_stage_questions`. The question source is
also mounted at `/workspace/workflows/stages/99-final/QUESTIONS.md`.
