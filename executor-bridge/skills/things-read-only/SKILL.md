---
name: things-read-only
description: >-
  Things 3 is the user's primary task manager and daily personal control center: their real
  to-dos, projects, areas, tags, deadlines, and Today and Upcoming plans live there. Use this
  skill whenever the user asks what is on their plate, what is due today or coming up, what they
  planned for the week, or which projects are active, even if they never mention Things. Things 3
  is distinct from Apple Reminders and from agent or cron reminders. This connection is strictly
  read-only: it can look things up but cannot create, edit, complete or delete anything.
---

# Things 3 (read-only)

Things 3 holds the user's actual commitments. Read it before answering questions about their tasks, schedule or projects; do not confuse it with Apple Reminders or with reminders an agent or cron job keeps.

## Start with the overview

Call `things_overview` first in a session. One call returns all tags, the active area-to-project hierarchy with IDs, today's active tasks and projects, and upcoming scheduled or due items within `lookahead_days`. Then drill in:

- `things_find_tasks`: filter by `schedule` (inbox, today, tonight, anytime, someday, upcoming), `status`, `project`, `area`, `tag`, `contains_text`, and deadline, scheduled or created date ranges. Defaults to active pending tasks; `schedule=today` includes tonight's tasks.
- `things_find_projects`: the same filters for projects; defaults to active projects.
- `things_show_task` (with checklist items) and `things_show_project` (headings and their tasks). Both take a UUID; `things_show_task` also accepts a UUID prefix.
- `things_find_areas`, `things_find_tags`, `things_find_headings` (by `project_uuid`).

`things_find_tasks` and `things_find_projects` are paginated (default 50, max 200): while `hasMore` is true, pass `offset=nextOffset` to get the rest before saying "that's everything". A recurring to-do whose current occurrence is done appears as its next occurrence with `materialized: false`.

Diagnostics, only for sync problems such as missing or stale tasks:

- `things_debug_raw`: every raw wire-format field of one task or project.
- `things_diagnose`: a full sync-pipeline report with history keys and email masked and no task titles or credentials. It is slow and heavy on Things Cloud; do not call it for ordinary questions.

## Read-only

These 10 tools are the whole surface, and all of them only read. There is no tool to create, edit, complete, cancel, schedule or delete anything, so never promise or imply a change was made. To help the user add a to-do, give them a Things URL they can open on their own device, with every value URL-encoded, for example:

```
things:///add?title=Call%20the%20dentist&when=today&deadline=2026-12-31&notes=Ask%20about%20January
```

Useful `add` parameters: `title`, `notes`, `when` (`today`, `tomorrow`, `evening`, `anytime`, `someday` or a date), `deadline`, `tags` (comma-separated, existing tags only), `list` (a project or area title) and `checklist-items` (newline-separated). Opening the link adds the to-do in Things 3; nothing is added until the user opens it.
