---
name: project-lifecycle
title: Staged project lifecycle
project:
  files:
    - project.yaml
  budget:
    wallMinutes: 240
    diskFreeGb: 4
  restricted:
    - id: holdout
      description: Open only after the model and decision rule are frozen.
stages:
  - id: 01-plan
    title: Plan
    workflow: stages/01-plan/STAGE.md
    questions: stages/01-plan/QUESTIONS.md
    deliverables:
      - PLAN.md
      - REFERENCES.md
    verify:
      - file: stages/01-plan/deliverables/REFERENCES.md
  - id: 02-build
    title: Build
    workflow: stages/02-build/STAGE.md
    questions: stages/02-build/QUESTIONS.md
    deliverables:
      - IMPLEMENTATION.md
      - EVIDENCE.md
      - path: NOTES.md
        optional: true
    verify:
      - file: stages/02-build/deliverables/EVIDENCE.md
  - id: 03-review
    title: Review
    workflow: stages/03-review/STAGE.md
    questions: stages/03-review/QUESTIONS.md
    deliverables:
      - REVIEW.md
      - DECISION.md
    verify:
      - command: ["python", "-c", "print('review validator ok')"]
  - id: 99-final
    title: Final deliverables
    workflow: stages/99-final/STAGE.md
    questions: stages/99-final/QUESTIONS.md
    final: true
    deliverables:
      - README.md
      - DELIVERY.md
    verify:
      - file: stages/99-final/deliverables/README.md
loops:
  - id: build-review
    title: Build and review search
    start: 02-build
    end: 03-review
    maxIterations: 2
    conditions:
      - id: evidence-weak
        text: The evidence cannot support the decision.
        action: Return to build with a cheaper discriminating test.
---
# Staged project lifecycle

A complete reference for a staged project. Start it with a project name; the
main workflow is then at `/workspace/WORKFLOW-MAIN.md` and the current stage is
served in the project context. Without a project, this file is still the
workflow you are reading now, but the stage mounts do not exist.

1. **Plan** — decide what the project is and collect evidence.
2. **Build** — produce the artifact and record the evidence.
3. **Review** — evaluate the result and freeze the decision.
4. **Final deliverables** — assemble the hand-off.

Each stage has its own folder, workflow, questions, deliverables, and optional
validators. agens verifies the deliverables, asks the fixed questions, and waits
for reviewer approval before promoting.

The template also provides read + execute helper scripts in the persistent
session workspace. They are described in the reference README and in
`skills/reference-guide`: `/workspace/scripts/prepare.py` creates the
data directory, and `/workspace/scripts/tools/check_evidence.py` catches
an empty evidence file. They do not install packages or change the image.

The project-level `budget` and `restricted` resources are optional. They are
enforced/recorded by agens; they are not prompts to the agent.

Read `/workspace/WORKFLOW-MAIN.md` for the full procedure. The current stage
workflow is also served in the project context and is mounted at
the current stage directory under `/workspace/workflows/stages/`.

Write each deliverable into the current stage `deliverables/` folder, for
example `/workspace/stages/01-plan/deliverables/PLAN.md`. A bare `PLAN.md` in
the stage root is not the deliverable agens verifies.
