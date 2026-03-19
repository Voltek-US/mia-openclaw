import type { Skill } from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import type { AnyAgentTool } from "./common.js";
import { jsonResult, readNumberParam, readStringParam } from "./common.js";

/**
 * In-memory FTS index for skill lookup.
 * Populated once at snapshot time; queried per tool call.
 *
 * Uses a simple TF-IDF-ish scoring over tokenized name + description fields.
 * No external dependencies — fast enough for <500 skills.
 */

type IndexedSkill = {
  name: string;
  description: string;
  location: string;
  /** Pre-tokenized searchable text (name + description, lowercased). */
  tokens: string[];
};

export type SkillsSearchIndex = {
  skills: IndexedSkill[];
  /** Inverted index: token → Set<skill index> */
  invertedIndex: Map<string, Set<number>>;
  /** Document frequency: token → count of docs containing it */
  docFreq: Map<string, number>;
  totalDocs: number;
};

// ── Tokenizer ──────────────────────────────────────────────────────────

const STOP_WORDS = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "but",
  "in",
  "on",
  "at",
  "to",
  "for",
  "of",
  "with",
  "by",
  "is",
  "it",
  "as",
  "be",
  "this",
  "that",
  "from",
  "are",
  "was",
  "were",
  "has",
  "have",
  "had",
  "not",
  "no",
  "can",
  "will",
  "use",
  "when",
  "you",
  "your",
]);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/[\s-]+/)
    .filter((t) => t.length > 1 && !STOP_WORDS.has(t));
}

// ── Index Builder ──────────────────────────────────────────────────────

export function buildSkillsSearchIndex(skills: Skill[]): SkillsSearchIndex {
  const indexed: IndexedSkill[] = [];
  const invertedIndex = new Map<string, Set<number>>();
  const docFreq = new Map<string, number>();

  for (const skill of skills) {
    const idx = indexed.length;
    const searchText = `${skill.name} ${skill.description ?? ""}`;
    const tokens = tokenize(searchText);
    // Boost name tokens by adding them twice
    const nameTokens = tokenize(skill.name);
    const allTokens = [...nameTokens, ...tokens];

    indexed.push({
      name: skill.name,
      description: skill.description ?? "",
      location: skill.filePath,
      tokens: allTokens,
    });

    const seen = new Set<string>();
    for (const token of allTokens) {
      if (!invertedIndex.has(token)) {
        invertedIndex.set(token, new Set());
      }
      invertedIndex.get(token)!.add(idx);
      if (!seen.has(token)) {
        seen.add(token);
        docFreq.set(token, (docFreq.get(token) ?? 0) + 1);
      }
    }
  }

  return { skills: indexed, invertedIndex, docFreq, totalDocs: indexed.length };
}

// ── Search ─────────────────────────────────────────────────────────────

type SearchResult = {
  name: string;
  description: string;
  location: string;
  score: number;
};

function searchIndex(index: SkillsSearchIndex, query: string, maxResults: number): SearchResult[] {
  const queryTokens = tokenize(query);
  if (queryTokens.length === 0) {
    // Empty query → return all skills (truncated)
    return index.skills.slice(0, maxResults).map((s) => ({
      name: s.name,
      description: s.description,
      location: s.location,
      score: 1,
    }));
  }

  // Collect candidate skill indices
  const candidateSet = new Set<number>();
  for (const token of queryTokens) {
    const matches = index.invertedIndex.get(token);
    if (matches) {
      for (const idx of matches) {
        candidateSet.add(idx);
      }
    }
    // Also check prefix matches for partial queries
    for (const [indexToken, idxSet] of index.invertedIndex) {
      if (indexToken.startsWith(token) && indexToken !== token) {
        for (const idx of idxSet) {
          candidateSet.add(idx);
        }
      }
    }
  }

  if (candidateSet.size === 0) {
    return [];
  }

  // Score each candidate using TF-IDF-ish scoring
  const scores: Array<{ idx: number; score: number }> = [];
  const logTotal = Math.log(index.totalDocs + 1);

  for (const idx of candidateSet) {
    const skill = index.skills[idx];
    let score = 0;

    for (const qToken of queryTokens) {
      // Exact match count in this document
      const tf = skill.tokens.filter((t) => t === qToken).length;
      // Prefix match count (weaker)
      const prefixTf = skill.tokens.filter((t) => t.startsWith(qToken) && t !== qToken).length;

      const df = index.docFreq.get(qToken) ?? 0;
      const idf = logTotal - Math.log(df + 1);

      score += tf * idf + prefixTf * idf * 0.3;
    }

    if (score > 0) {
      scores.push({ idx, score });
    }
  }

  scores.sort((a, b) => b.score - a.score);

  return scores.slice(0, maxResults).map(({ idx, score }) => ({
    name: index.skills[idx].name,
    description: index.skills[idx].description,
    location: index.skills[idx].location,
    score: Math.round(score * 1000) / 1000,
  }));
}

// ── Tool ───────────────────────────────────────────────────────────────

const SkillsSearchSchema = Type.Object({
  query: Type.String({ description: "Natural language query describing what you need to do." }),
  maxResults: Type.Optional(
    Type.Number({ description: "Maximum results to return (default 5).", minimum: 1, maximum: 20 }),
  ),
});

/**
 * Create the skills_search agent tool.
 *
 * @param index - Pre-built search index from `buildSkillsSearchIndex`.
 *                If null/undefined, the tool returns an empty result set.
 */
export function createSkillsSearchTool(index: SkillsSearchIndex | null): AnyAgentTool {
  return {
    label: "Skills Search",
    name: "skills_search",
    description:
      "Search available skills by description. Use before reading a SKILL.md to find the right skill for a task. Returns matching skill names, descriptions, and file locations.",
    parameters: SkillsSearchSchema,
    execute: async (_toolCallId, params) => {
      const query = readStringParam(params, "query", { required: true });
      const maxResults = readNumberParam(params, "maxResults") ?? 5;

      if (!index || index.totalDocs === 0) {
        return jsonResult({
          results: [],
          totalSkills: 0,
          message: "No skills are currently installed.",
        });
      }

      const results = searchIndex(index, query, maxResults);

      return jsonResult({
        results,
        totalSkills: index.totalDocs,
        query,
      });
    },
  };
}

/**
 * Compact prompt instruction to replace the full XML skills list.
 * Injected into the system prompt when skills search mode is enabled.
 */
export function formatSkillsSearchPrompt(totalSkills: number): string {
  if (totalSkills === 0) {
    return "";
  }
  return [
    "",
    `${totalSkills} skills are installed but not listed here to save tokens.`,
    "Use the `skills_search` tool to find the right skill for a task before reading its SKILL.md.",
    "When a skill file references a relative path, resolve it against the skill directory (parent of SKILL.md / dirname of the path) and use that absolute path in tool commands.",
  ].join("\n");
}
