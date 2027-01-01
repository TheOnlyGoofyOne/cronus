import type { ToolSpec } from './ToolRegistry'
import type { InFlightLedgerService } from '../InFlightLedgerService'

/**
 * CRN-32 items 3+6 — the confirm-done door for the in-flight ledger.
 *
 * The ledger's law: entries clear ONLY when confirmed done. The model wakes
 * with "check these first", verifies each job with its own tool calls at the
 * RECORDED paths, then closes the entry here. One verb, one job — the note
 * tears off the monitor when the work is verified, never before.
 */
export function inflightTools(inflight: InFlightLedgerService, sessionId: () => number): ToolSpec[] {
  return [
    {
      def: {
        name: 'inflight_close',
        description:
          'Close an in-flight ledger entry after YOU have verified the work it recorded (process/artifacts checked with your own tool calls). Pass the entry id from the IN-FLIGHT LEDGER block and an optional note with the verified outcome. Do not close entries you have not checked — the ledger exists so claims match reality.',
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'the entry id, e.g. if-xxxx' },
            note: { type: 'string', description: 'optional verified outcome, e.g. "artifact found, 311MB, done 04:03"' }
          },
          required: ['id']
        },
        sensitive: false
      },
      summary: (a) => `close ${String(a.id ?? '')}`,
      run: async (a) => {
        const id = String(a.id ?? '').trim()
        if (!id) return 'No entry id given.'
        const ok = inflight.close(sessionId(), id, a.note ? String(a.note) : undefined)
        return ok
          ? `Ledger entry ${id} closed — the note is torn off.`
          : `No open ledger entry with id ${id} (already closed, or wrong id — the IN-FLIGHT LEDGER block lists what is open).`
      }
    }
  ]
}