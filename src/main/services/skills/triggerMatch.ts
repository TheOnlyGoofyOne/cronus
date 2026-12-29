/**
 * TRIGGER-BASED SKILL INJECTION — decision layer (BUILD-7 spine step 7).
 *
 * The 2026-12-28 root cause: the taskboard skill EXISTED and said "read me
 * first", but the model skipped the read and hallucinated the work. Prompt-
 * side rules are advisory. This module makes loading structural: each
 * SKILL.md carries a `triggers:` list (comma-separated, case-insensitive
 * substring match — the format the skill-builder skill already documents);
 * AIService scans the incoming user message and AUTO-INJECTS the matched
 * skill bodies into context before the model turn, with a load receipt.
 *
 * "Soft where they guide, hard where they gate" — this is the hard part.
 * Pure module: no electron, no services — unit-testable on node directly.
 */

/** parse the `triggers:` line of a SKILL.md (comma-separated, lowercased) */
export function parseTriggers(skillText: string): string[] {
  const m = skillText.match(/^triggers:\s*(.+)$/m)
  if (!m) return []
  return m[1]
    .split(',')
    .map((s) => s.trim().toLowerCase().replace(/^["']|["']$/g, ''))
    .filter((s) => s.length >= 2)
}

export interface SkillTriggers {
  name: string
  triggers: string[]
}

export interface SkillMatch {
  name: string
  matched: string[]
}

/**
 * Match an incoming user message against the skills' trigger lists.
 * Substring, case-insensitive. At most `max` skills match (context is a
 * budget, not a landfill); longest trigger wins the tie for reporting.
 * Skills without triggers never match — they stay read-on-demand.
 */
export function matchSkillTriggers(
  userText: string,
  skills: SkillTriggers[],
  max = 2
): SkillMatch[] {
  if (!userText || !userText.trim()) return []
  const lower = userText.toLowerCase()
  const out: SkillMatch[] = []
  for (const s of skills) {
    if (!s.triggers.length) continue
    const matched = s.triggers.filter((t) => lower.includes(t))
    if (matched.length > 0) out.push({ name: s.name, matched })
    if (out.length >= max) break
  }
  return out
}