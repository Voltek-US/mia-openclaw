import type { Skill } from "@mariozechner/pi-coding-agent";
import { describe, expect, it } from "vitest";
import {
  buildSkillsSearchIndex,
  createSkillsSearchTool,
  formatSkillsSearchPrompt,
} from "./skills-search-tool.js";

function makeSkill(name: string, description: string): Skill {
  return {
    name,
    description,
    filePath: `~/skills/${name}/SKILL.md`,
    baseDir: `~/skills/${name}`,
    source: "",
    disableModelInvocation: false,
  };
}

describe("buildSkillsSearchIndex", () => {
  it("indexes skills and returns correct totalDocs", () => {
    const skills = [
      makeSkill("weather", "Get current weather and forecasts"),
      makeSkill("github", "GitHub operations via gh CLI"),
      makeSkill("xurl", "Make authenticated requests to X API"),
    ];
    const index = buildSkillsSearchIndex(skills);
    expect(index.totalDocs).toBe(3);
    expect(index.skills).toHaveLength(3);
    expect(index.invertedIndex.size).toBeGreaterThan(0);
  });

  it("handles empty skills list", () => {
    const index = buildSkillsSearchIndex([]);
    expect(index.totalDocs).toBe(0);
    expect(index.skills).toHaveLength(0);
  });
});

describe("createSkillsSearchTool", () => {
  it("creates a tool with correct name and schema", () => {
    const index = buildSkillsSearchIndex([]);
    const tool = createSkillsSearchTool(index);
    expect(tool.name).toBe("skills_search");
    expect(tool.description).toContain("Search available skills");
  });

  it("returns matching results for a relevant query", async () => {
    const skills = [
      makeSkill("weather", "Get current weather and forecasts for any location"),
      makeSkill("github", "GitHub operations via gh CLI: issues, PRs, CI runs"),
      makeSkill("xurl", "Make authenticated requests to the X Twitter API"),
      makeSkill("summarize", "Summarize or extract text from URLs and podcasts"),
      makeSkill("nano-banana-pro", "Generate or edit images via Gemini"),
    ];
    const index = buildSkillsSearchIndex(skills);
    const tool = createSkillsSearchTool(index);

    const result = await tool.execute("test-id", { query: "weather forecast" });
    const parsed = JSON.parse((result as { content: Array<{ text: string }> }).content[0].text);

    expect(parsed.totalSkills).toBe(5);
    expect(parsed.results.length).toBeGreaterThan(0);
    expect(parsed.results[0].name).toBe("weather");
  });

  it("returns results for GitHub query", async () => {
    const skills = [
      makeSkill("weather", "Get current weather and forecasts"),
      makeSkill("github", "GitHub operations via gh CLI: issues, PRs, CI runs, code review"),
      makeSkill("gh-issues", "Fetch GitHub issues and spawn sub-agents to fix them"),
    ];
    const index = buildSkillsSearchIndex(skills);
    const tool = createSkillsSearchTool(index);

    const result = await tool.execute("test-id", { query: "github pull requests" });
    const parsed = JSON.parse((result as { content: Array<{ text: string }> }).content[0].text);

    expect(parsed.results.length).toBeGreaterThanOrEqual(1);
    const names = parsed.results.map((r: { name: string }) => r.name);
    expect(names).toContain("github");
  });

  it("returns empty results for no match", async () => {
    const skills = [
      makeSkill("weather", "Get current weather"),
      makeSkill("github", "GitHub CLI operations"),
    ];
    const index = buildSkillsSearchIndex(skills);
    const tool = createSkillsSearchTool(index);

    const result = await tool.execute("test-id", { query: "quantum physics simulation" });
    const parsed = JSON.parse((result as { content: Array<{ text: string }> }).content[0].text);

    expect(parsed.results).toHaveLength(0);
  });

  it("handles null index gracefully", async () => {
    const tool = createSkillsSearchTool(null);
    const result = await tool.execute("test-id", { query: "anything" });
    const parsed = JSON.parse((result as { content: Array<{ text: string }> }).content[0].text);

    expect(parsed.totalSkills).toBe(0);
    expect(parsed.results).toHaveLength(0);
  });
});

describe("formatSkillsSearchPrompt", () => {
  it("returns empty for zero skills", () => {
    expect(formatSkillsSearchPrompt(0)).toBe("");
  });

  it("returns compact prompt for non-zero skills", () => {
    const prompt = formatSkillsSearchPrompt(42);
    expect(prompt).toContain("42 skills are installed");
    expect(prompt).toContain("skills_search");
    expect(prompt.length).toBeLessThan(400);
  });
});
