/**
 * The skills from `getSkills()` as an extension on ThinkHarness's core: the
 * skill tools, listed again on each build. The catalog itself is a block
 * of Think's context (`ThinkSkills.initialize`, at start), which reminds
 * the model when it changes. The same `ThinkSkills` Think uses.
 *
 * @internal Not exported from any entry point.
 */
import type { SkillScriptRunner } from "agents/skills";
import type { ThinkSkills } from "../../skills-runtime";
import { setTool, type ThinkExtension } from "./workspace";

/** The skills tools that only read. */
const SKILL_READS = new Set(["activate_skill", "read_skill_resource"]);

/**
 * List the catalog again on each build and offer its tools; nothing while
 * no catalog loaded.
 *
 * @internal
 */
export function skillsExtension(
  skills: ThinkSkills,
  scriptRunner: () => SkillScriptRunner | null
): ThinkExtension {
  return (ctx) => {
    ctx.tools.transform(async (tools) => {
      await skills.refresh();
      for (const [name, tool] of Object.entries(skills.tools(scriptRunner))) {
        setTool(tools, name, tool, SKILL_READS);
      }
    });
  };
}
