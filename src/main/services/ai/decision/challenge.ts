/**
 * CHALLENGE DETECTION — decision layer (BUILD-7 spine step 6).
 *
 * Failure class 4 from the 2026-12-28 log: DOUBLING DOWN on a fabricated
 * claim when challenged. The spec (skill-enforcement-spec.md): "A
 * harness-level re-read trigger should fire on dispute" — challenge =
 * lookup, not defense of confidence.
 *
 * When the user's message disputes a prior claim, AIService injects a
 * verify-first directive BEFORE the model turn, and if the model still
 * ends the turn with zero tool calls while re-asserting completion claims,
 * the loop nudges ONCE (same bounded pattern as the phantom guard).
 *
 * Deliberately narrow — a false positive costs one directive message.
 * Pure module: no electron, no services — unit-testable on node directly.
 */

const CHALLENGE_PATTERNS: RegExp[] = [
  /\bare you sure\b/i,
  /\bdid you really\b/i,
  /\bno[,\s]+you didn'?t\b/i,
  /\bi don'?t see (it|them|that|any|the)\b/i,
  /\b(do(es)?n'?t exist|didn'?t happen|never (happened|existed))\b/i,
  /\bprove it\b/i,
  /\b(look again|check again|re-?check)\b/i,
  /\bmade (it|that) up\b/i,
  /\bfabricat/i,
  /\bthat'?s (not true|wrong|a lie|false)\b/i,
  /\b(lying|lied)\b/i,
  /\byou (did ?n'?t|never) (do|create|wrote|write|delete|move|commit|push|toggle)\b/i
]

/** true when the user's message disputes something the assistant claimed */
export function isChallenge(text: string): boolean {
  if (!text || !text.trim()) return false
  return CHALLENGE_PATTERNS.some((p) => p.test(text))
}

/** the pre-turn directive: verify with ONE real call before replying */
export const CHALLENGE_DIRECTIVE =
  '\n\n[HARNESS CHECK: the user is disputing something you claimed in an earlier reply. ' +
  'Before you answer: make ONE verification tool call RIGHT NOW that proves or disproves the ' +
  'disputed fact (fs_read the file, list the board, git log — whatever the dispute is about). ' +
  'Report what the tool ACTUALLY returned. If it disproves your claim, admit it plainly and ' +
  'fix it. Doubling down without a fresh verification call is a violation.]'

/** the bounded nudge: no tool call + re-asserted claim under challenge */
export const CHALLENGE_NUDGE =
  '\n\n[HARNESS CHECK: the user disputed your claim, you made NO verification tool call this ' +
  'turn, and your reply still asserts a completed action. Either make the verification call ' +
  'now and report what it returns, or retract the claim in plain words. Doubling down ' +
  'without verification is a violation.]'