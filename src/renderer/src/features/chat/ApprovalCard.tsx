import { motion, AnimatePresence } from 'framer-motion'
import { useApprovalStore } from './useApprovalStore'

/**
 * Permission gate (CRN-4 SPINE 3 — ruling 4): sensitive tool calls and
 * out-of-territory reaches pause the agent loop until the user answers.
 * Four options:
 *   Allow once          — this call only
 *   Allow for this folder — persisted to the folder's grants; every future
 *                         chat filed in it inherits (hidden when unfiled)
 *   Allow temporarily   — ~5 minutes, in-memory, expires
 *   Deny                — the model is directed to find another way inside
 *                         its territory
 * Rendered above the composer.
 */
export function ApprovalCard(): React.JSX.Element {
  const queue = useApprovalStore((s) => s.queue)
  const respond = useApprovalStore((s) => s.respond)
  const current = queue[0]

  const btn =
    'rounded-lg px-3 py-1.5 font-ui text-xs font-bold uppercase tracking-widest transition-all'
  const soft =
    'rounded-lg border border-white/15 px-3 py-1.5 font-ui text-xs font-bold uppercase tracking-widest text-dim transition-colors hover:bg-white/5 hover:text-body'

  return (
    <AnimatePresence>
      {current && (
        <motion.div
          initial={{ opacity: 0, y: 12, scale: 0.98 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: 8 }}
          transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }}
          className="brackets mx-3 mb-2 rounded-xl border px-4 py-3"
          style={{
            borderColor: 'color-mix(in srgb, var(--danger) 45%, transparent)',
            background: 'color-mix(in srgb, var(--danger) 7%, transparent)'
          }}
        >
          <p className="font-display text-[10px] uppercase tracking-[0.3em] text-danger">
            Permission required
          </p>
          <p className="mt-1.5 font-mono text-xs text-body">
            <span className="font-semibold">{current.tool}</span>
            <span className="text-dim"> — {current.summary}</span>
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button
              onClick={() => respond(current.approvalId, 'approve')}
              title="Allow this one call only"
              className={btn}
              style={{
                background: 'color-mix(in srgb, var(--accent) 18%, transparent)',
                border: '1px solid var(--accent-dim)',
                color: 'var(--accent-bright)'
              }}
            >
              Allow once
            </button>
            {current.folderId != null && (
              <button
                onClick={() => respond(current.approvalId, 'folder')}
                title="Save this grant to the project folder — every chat filed in it inherits, no re-asking"
                className={btn}
                style={{
                  background: 'color-mix(in srgb, var(--success) 12%, transparent)',
                  border: '1px solid color-mix(in srgb, var(--success) 40%, transparent)',
                  color: 'var(--success)'
                }}
              >
                Allow for this folder
              </button>
            )}
            <button
              onClick={() => respond(current.approvalId, 'temp')}
              title="Allow for about 5 minutes, then it asks again"
              className={soft}
            >
              Allow temporarily
            </button>
            <button
              onClick={() => respond(current.approvalId, 'deny')}
              title="Refuse — the assistant is told to find another way inside its folder"
              className={soft}
            >
              Deny
            </button>
            {queue.length > 1 && (
              <span className="ml-auto font-mono text-[10px] text-dim">
                +{queue.length - 1} queued
              </span>
            )}
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}