# Agent Skills

Status: implemented. Skills are files; `agents/skills` parses them and loads
them from a Computer Workspace, R2, or a manifest. The script runner is
experimental.

## Model

Skills are meant to be an emergent property of a Workspace: write a
`SKILL.md` into `/workspace/.agents/skills/<name>/` and the agent has a new
skill on its next turn. There is no build step, no registry to update, and no
copy to keep in sync. Other stores (R2, code) follow the same layout.

## Parsing

`parseSkill(markdown, { directory })` in `agents/skills/markdown.ts` is the
one parser (frontmatter rules live in `skill.ts`, which does not load
`yaml`). It returns `{ ok: true, value, warnings }` or `{ ok: false, error }`;
it never throws and never returns `null`.

## Think

Think used to copy sources into the Workspace (`skillWorkspace`) and bundle
skills at build time (`agents:skills` and the Vite plugin). Both are gone:
skills in the Workspace are read directly, and Computer will own seeding.

## Scripts

With a Workspace, scripts are files and the model runs them with the
Workspace's `exec` tool from the skill's `location`. That is the preferred
path.

## Alternatives

### Bundle skills at build time

The `agents:skills` Vite import embedded skills in the Worker bundle. It made
skills a build artifact: changing one meant a deploy, and the agent could not
author its own. Removed in favor of Workspace files.

### Project sources into the Workspace

`skillWorkspace` copied source skills into `/workspace/.agents/skills` and
tracked a projection fingerprint. The sources stayed authoritative, so a skill
written only in the Workspace was never discovered. Reading the Workspace
directly removes the two-copy problem.

### Strict parsing on read

Rejecting every skill that breaks a rule (and returning the validation error
when the model activates it) makes mistakes loud, but skills written for
other agents often have names that are not lowercase or do not match their
folder, and they would stop working. We follow the spec's guide instead:
load with warnings, and validate strictly (no warnings) when a skill is
written.
