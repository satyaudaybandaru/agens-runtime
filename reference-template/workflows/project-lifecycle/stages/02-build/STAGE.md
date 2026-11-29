# Stage 02 — Build

Read `/workspace/WORKFLOW-MAIN.md` first.

## Do

- Implement the smallest version that can produce evidence.
- Run the tests or experiments named in the plan.
- Record the exact command, inputs, versions, and outputs.
- If something fails, record the diagnosis and the one change that followed.

## Deliverables

- `IMPLEMENTATION.md` — what you built, how to run it, and the important files.
- `EVIDENCE.md` — commands, measurements, test results, and artifact paths.
- `NOTES.md` — optional; anything the reviewer should know that does not belong in the evidence.

The template helper
`/workspace/scripts/tools/check_evidence.py` catches an empty or missing
`EVIDENCE.md` before you call `stage.complete`:

```sh
python /workspace/scripts/tools/check_evidence.py EVIDENCE.md
```

## Stage questions

Call `stage.complete` after the deliverables pass. agens returns the fixed
questions; answer them with `answer_stage_questions`. The question source is
also mounted at `/workspace/workflows/stages/02-build/QUESTIONS.md`.
