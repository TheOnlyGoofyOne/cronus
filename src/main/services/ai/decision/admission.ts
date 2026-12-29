/**
 * ADMISSION GATE — decision layer (BUILD-7 spine step 5, the HARDEST piece).
 *
 * Stolen from OpenClaw's gateway (MIT, read directly from their source):
 *   - operations-as-objects: every agent turn IS a TurnOperation with an
 *     explicit lifecycle (running -> committed/aborted)
 *   - nothing executes unadmitted: executeCalls() requires a CallGrant per
 *     call; no grant = blocked, ledgered, and VISIBLE — never a silent skip
 *   - one path constructs the grant: admitCall() is the ONLY function that
 *     can mint a CallGrant (OpenClaw's decideTurnGrant doctrine). There is
 *     no other constructor, so there is no improvising path.
 *   - caller identity threads with the work (DL3): the TurnOperation carries
 *     who admitted the turn (desktop vs portal) and every grant knows it —
 *     "did the user actually authorize this?" becomes a lookup.
 *
 * Pure module: no electron, no services — unit-testable on node directly.
 */

import { randomUUID } from 'crypto'
import type { ToolCall } from '@shared/tools'

/** who initiated the turn — DL3 caller identity, rides every grant */
export type OperationSource = 'desktop' | 'portal'

export type OperationState = 'running' | 'committed' | 'aborted'

/** The admitted unit of work: one user turn. Constructed exactly once per
 *  turn, at the chat() entry — the only place a TurnOperation is born. */
export class TurnOperation {
  state: OperationState = 'running'
  constructor(
    readonly requestId: string,
    readonly mode: string,
    readonly source: OperationSource,
    readonly admittedAt: number = Date.now()
  ) {}

  commit(): void {
    this.state = 'committed'
  }

  abort(): void {
    this.state = 'aborted'
  }
}

/** the receipt that authorizes ONE tool call to execute */
export interface CallGrant {
  grantId: string
  callId: string
  tool: string
  /** the operation this call was admitted under — identity lookup */
  operation: TurnOperation
  admittedAt: number
}

export type AdmissionDenial = 'no-operation' | 'operation-not-running'

export type AdmissionResult = { grant: CallGrant; denied?: undefined } | { grant?: undefined; denied: AdmissionDenial }

/**
 * THE single path that constructs a grant. If this function says no, the
 * call does not exist as far as execution is concerned — the loop records
 * the denial and moves on. (OpenClaw guardrail: only decideTurnGrant
 * constructs TurnGrant; here, only admitCall constructs CallGrant.)
 */
export function admitCall(
  operation: TurnOperation | undefined,
  call: ToolCall
): AdmissionResult {
  if (!operation) return { denied: 'no-operation' }
  if (operation.state !== 'running') return { denied: 'operation-not-running' }
  return {
    grant: {
      grantId: randomUUID(),
      callId: call.id,
      tool: call.name,
      operation,
      admittedAt: Date.now()
    }
  }
}