---
name: reference-guide
description: How to work inside a agens staged project without breaking stage scope, deliverables, or review.
---

# Staged project guide

This environment runs one project through named stages. agens owns the stage
state; you own the work.

## Rules

1. Read `/workspace/WORKFLOW-MAIN.md` first.
2. Work only in the current stage. Previous stages are read-only; future stages
   are masked.
3. Put required outputs in `/workspace/stages/<current>/deliverables/` (or `deliverables/` from the stage workdir).
4. Call `stage.complete` when the deliverables are ready.
5. When agens returns questions, answer them with `answer_stage_questions`.
6. Wait for reviewer approval. You cannot approve your own stage.
7. If interrupted, stay in the same stage, address the feedback, and call
   `stage.complete` again.
8. Use `project.copy_deliverable` to reuse a previous deliverable without a key.
9. Use `run.start` / `run.record` / `run.finish` for measurements; declare the
   protocol.
10. If context is lost, call `project.status({ context: true })` to reload the
    main workflow, current stage workflow, disclosed environment variables, and
    loop state.
11. For any GUI or desktop work, use `cua.*` only. Do not drive X through
    `shell.*` (`xdotool`, `wmctrl`, `scrot`, `import`, `ffmpeg x11grab`), scrape
    or click the VNC/noVNC viewer, or use Playwright/Puppeteer for visible
    browser interaction. Use `cua.screenshot` / `envs_screenshot` for screen
    evidence. `shell.*` still works in both headless and desktop environments
    for commands, files, tests, and headless browser automation. SSH is
    independent of the desktop and remains available in both modes.

## Template helpers

The template provides two read + execute helpers in the persistent session
workspace. They are ordinary Python programs, not installers, and they are not
on `PATH`:

- `/workspace/scripts/prepare.py` — create and report the project data
  directory. Run it with `python /workspace/scripts/prepare.py`.
- `/workspace/scripts/tools/check_evidence.py` — fail when an evidence
  file is missing or empty. Run it from the stage folder, for example
  `python /workspace/scripts/tools/check_evidence.py EVIDENCE.md`.

## Do not

- write to a previous stage without a stage key;
- write to a future stage;
- call `stage.complete` to skip the questions;
- use `answer_stage_questions` outside stage evaluation;
- treat `STAGE-QA.md` as yours; agens generates it.
