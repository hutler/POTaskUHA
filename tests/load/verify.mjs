import { DatabaseSync } from 'node:sqlite'
import { percentiles } from './stats.mjs'

// The server is stopped. Read the actual audit and final rows from the WAL
// snapshot, not an in-memory copy of the HTTP responses.
export function verify({ report, file, fixture }, feed, writes) {
  const db = new DatabaseSync(file)
  const { profile, measured } = report
  const issued = new Map(writes.map((w) => [w.id, w]))
  const expected = new Set(writes.filter((w) => w.ack).map((w) => w.id))
  const seen = new Set(),
    receipts = new Set()
  const audit = {
    requested: writes.length,
    acknowledged: expected.size,
    entries: 0,
    duplicates: 0,
    unexpected: 0,
    missing: 0,
    committedWithoutAck: 0,
    wrongPayload: 0,
    wrongState: 0,
    wrongReceipt: 0,
    warmupMatched: 0,
    measuredMatched: 0,
  }
  const sse = {
    ready: feed.ready,
    disconnects: feed.disconnects,
    resync: feed.resync,
    invalid: feed.invalid,
    duplicates: feed.duplicates,
    gaps: feed.gaps,
    allReceived: feed.received,
    allExpected: feed.limit * feed.clients,
    wrongEvent: 0,
    missing: 0,
    negativeLag: 0,
  }
  const lags = []
  try {
    const getTask = db.prepare(
      "SELECT revision,status,json_extract(fields,'$.estimate') estimate FROM tasks WHERE id=? AND project=?",
    )
    const getComment = db.prepare('SELECT body,author FROM comments WHERE id=? AND task=? AND project=?')
    const rows = db.prepare('SELECT * FROM audit WHERE project=? AND seq>? ORDER BY seq')
    for (const entry of rows.iterate(fixture.project, report.fixture.counts.audit)) {
      const index = ++audit.entries
      const id = entry.request_id
      const op = issued.get(id)
      if (!op) {
        audit.unexpected++
        continue
      }
      if (seen.has(id)) {
        audit.duplicates++
        continue
      }
      seen.add(id)
      if (!op.ack) audit.committedWithoutAck++
      else if (op.measured) audit.measuredMatched++
      else audit.warmupMatched++
      const payload = JSON.parse(entry.details)
      if (entry.task !== op.task || entry.action !== op.action || entry.actor !== op.actor)
        audit.wrongPayload++
      if (op.kind === 'comment') {
        const c = getComment.get(op.commentId || payload.after?.id || '', op.task, fixture.project)
        if (c?.body !== op.body.body || c?.author !== op.actor) audit.wrongState++
        if (payload.after?.body !== op.body.body || (op.ack && payload.after?.id !== op.commentId))
          audit.wrongPayload++
      } else {
        const field = op.kind === 'update' ? 'estimate' : 'status'
        const t = getTask.get(op.task, fixture.project)
        if (t?.revision !== 2 || t[field] !== op.body[field]) audit.wrongState++
        if (payload.changes?.[field]?.after !== op.body[field] || payload.revision !== 2) audit.wrongPayload++
      }
      const event = feed.events[index]
      if (event?.task_id !== op.task || event?.kind !== op.action) sse.wrongEvent++
      const at = Date.parse(entry.created_at)
      for (let client = 0; client < feed.clients; client++) {
        const arrival = feed.arrivals[(index - 1) * feed.clients + client]
        if (!arrival) {
          sse.missing++
          continue
        }
        const lag = arrival - at
        if (lag < 0) sse.negativeLag++
        if (op.measured) lags.push(lag)
      }
    }
    audit.missing = [...expected].filter((id) => !seen.has(id)).length
    sse.expectedFromCommits = audit.entries * feed.clients
    for (const receipt of db
      .prepare('SELECT key,op,actor FROM receipts WHERE project=?')
      .iterate(fixture.project)) {
      const op = issued.get(receipt.key)
      if (
        !seen.has(receipt.key) ||
        receipts.has(receipt.key) ||
        !op ||
        op.actor !== receipt.actor ||
        op.action !== receipt.op
      )
        audit.wrongReceipt++
      receipts.add(receipt.key)
    }
    for (const id of seen) if (!receipts.has(id)) audit.wrongReceipt++
    audit.receipts = receipts.size
    audit.commentCount = db.prepare('SELECT count(*) n FROM comments').get().n
    audit.expectedComments =
      report.fixture.counts.comments + writes.filter((w) => w.kind === 'comment' && seen.has(w.id)).length
    audit.integrity =
      db.prepare('PRAGMA integrity_check').get().integrity_check === 'ok' &&
      !db.prepare('PRAGMA foreign_key_check').get()
  } finally {
    db.close()
  }
  sse.measuredLagMs = percentiles(lags)
  report.audit = audit
  report.sse = sse
  const windows = report.windows.filter((w) => w.phase === 'measured')
  const checks = {
    profile: profile.mode === 'full' && profile.warmup === 300 && profile.seconds === 1800,
    requests:
      Object.values(measured.operations).every((op) => op.ok === op.target) &&
      (!report.warmup || Object.values(report.warmup.operations).every((op) => op.ok === op.target)),
    plannedConflict:
      report.plannedConflict.status === 412 && report.plannedConflict.code === 'revision_conflict',
    audit:
      audit.entries === writes.length &&
      audit.measuredMatched === 10 * profile.seconds &&
      audit.warmupMatched === 10 * profile.warmup &&
      audit.integrity &&
      audit.expectedComments === audit.commentCount &&
      ![
        audit.committedWithoutAck,
        audit.duplicates,
        audit.unexpected,
        audit.missing,
        audit.wrongPayload,
        audit.wrongState,
        audit.wrongReceipt,
      ].some(Boolean),
    sse:
      sse.ready === profile.sessions &&
      sse.allReceived === sse.allExpected &&
      ![sse.disconnects, sse.resync, sse.invalid, sse.gaps, sse.duplicates, sse.wrongEvent, sse.missing].some(
        Boolean,
      ),
    telemetry:
      measured.writer.queueMs.n === profile.seconds * 10 &&
      measured.writer.heldMs.n === profile.seconds * 10 &&
      report.resources.rssSamples > 0,
    boardP95: measured.operations.board.latencyMs.p95 <= 300,
    writeP95: measured.writes.latencyMs.p95 <= 500,
    noContinuousGrowth:
      windows.length < 3 || !windows.every((w, i) => !i || w.inflight > windows[i - 1].inflight),
  }
  checks.passed =
    checks.requests &&
    checks.plannedConflict &&
    checks.audit &&
    checks.sse &&
    checks.telemetry &&
    checks.noContinuousGrowth &&
    (profile.mode === 'smoke' || (checks.boardP95 && checks.writeP95))
  report.checks = checks
  console.error(
    'Checked',
    audit.measuredMatched,
    'request IDs · SSE',
    sse.allReceived,
    'of',
    sse.allExpected,
    '· passed:',
    checks.passed,
  )
}
