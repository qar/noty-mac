# Workflow MVP

## Purpose

A workflow represents a durable responsibility. Each request or release creates a workflow run with an immutable copy of the current stages and tasks.

## Task Model

- Stages are ordered. A serial stage unlocks one task at a time; a parallel stage unlocks all its tasks together.
- A stage starts only after every task in the previous stage succeeded or was explicitly skipped.
- Users complete manual and approval tasks and start command and AI tasks in configured workflows.
- Plane automation rules start their own background runs. See the [automation tutorial](automation.md).
- A failed or interrupted task blocks downstream work. It can be retried in the same context or skipped with a required reason.
- Run completion distinguishes clean completion from completion containing skipped tasks.

## Repository Safety

- Each workflow run creates one worktree per referenced repository under the configured global worktrees directory.
- Tasks in that run share the repository worktree; separate runs never share one.
- Git and task commands use argument arrays with `shell: false`.
- Manually started workflows use existing local refs. Plane delivery rules fetch the configured branch and push a feature branch after the agent verifies its work.
- A repository and local base ref must exist before the run is created. Partial context creation is rolled back on failure.

## Template Variables

Command arguments and AI prompts support `{{run.title}}`, `{{run.version}}`, `{{run.workItem}}`, `{{repo.<alias>.path}}`, and `{{repo.<alias>.branch}}`. A missing variable prevents the task from starting.

## Deferred Integrations

Use manual or approval tasks with evidence for email, package uploads, and releases. Plane delivery rules can create GitHub PRs and update the corresponding work item.
