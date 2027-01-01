import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiError } from '../api/client'
import { useTracking } from '../api/hooks'
import type { Watch } from '../api/types'
import { inputDay, withDay } from '../lib/format'

/** Every viewing of one title, latest first: fix a date, or delete one viewing alone. */
export default function WatchDatesSheet({
  title,
  watches,
  onClose,
}: {
  title: string
  watches: Watch[]
  onClose: () => void
}) {
  const { t } = useTranslation()
  const tracking = useTracking()
  // Days picked but not saved yet, by viewing id.
  const [picked, setPicked] = useState<Record<number, string>>({})
  const [error, setError] = useState<string | null>(null)
  const today = inputDay(new Date())

  const rows = [...watches].sort((a, b) => b.watchedAt.localeCompare(a.watchedAt))
  const changed = rows.filter((w) => picked[w.id] !== undefined && picked[w.id] !== inputDay(w.watchedAt))
  // The picker can be cleared, and a typed date can escape min and max.
  const valid = changed.every((w) => picked[w.id] >= '1900-01-01' && picked[w.id] <= today)

  const fail = (err: unknown) =>
    setError(t(err instanceof ApiError && err.code === 'duplicate_watch' ? 'watches.duplicate' : 'common.networkError'))

  const save = async () => {
    setError(null)
    try {
      for (const w of changed) {
        await tracking.mutateAsync({
          method: 'patch',
          path: `/api/watches/${w.id}`,
          body: { watchedAt: withDay(w.watchedAt, picked[w.id]).toISOString() },
        })
      }
      onClose()
    } catch (err) {
      fail(err)
    }
  }

  const remove = async (w: Watch) => {
    setError(null)
    try {
      await tracking.mutateAsync({ method: 'delete', path: `/api/watches/${w.id}` })
      if (rows.length === 1) onClose()
    } catch (err) {
      fail(err)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 sm:items-center" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('watches.title')}
        onClick={(e) => e.stopPropagation()}
        className="bg-surface flex max-h-[80dvh] w-full max-w-md flex-col rounded-t-3xl border border-line p-6 sm:rounded-3xl"
      >
        <div className="text-lg font-extrabold">{t('watches.title')}</div>
        <div className="text-muted truncate text-[13px] font-semibold">{title}</div>
        <div className="mt-4 flex min-h-0 flex-col gap-2 overflow-y-auto">
          {rows.map((w) => (
            <div key={w.id} className="flex items-center gap-2">
              <input
                type="date"
                min="1900-01-01"
                max={today}
                aria-label={t('watches.date')}
                value={picked[w.id] ?? inputDay(w.watchedAt)}
                onChange={(e) => setPicked({ ...picked, [w.id]: e.target.value })}
                className="bg-card min-w-0 flex-1 rounded-[14px] border border-white/8 px-4 py-3 text-base font-semibold outline-none"
              />
              <button
                type="button"
                disabled={tracking.isPending}
                onClick={() => void remove(w)}
                className="text-danger flex-none px-2 py-3 text-[13px] font-bold disabled:opacity-50"
              >
                {t('watches.delete')}
              </button>
            </div>
          ))}
        </div>
        {error && <div className="text-danger mt-3 text-[13px] font-semibold">{error}</div>}
        <button
          type="button"
          disabled={changed.length === 0 || !valid || tracking.isPending}
          onClick={() => void save()}
          className="bg-accent text-ink mt-4 flex-none rounded-[14px] py-3.5 text-[15px] font-extrabold disabled:opacity-50"
        >
          {t('watches.save')}
        </button>
      </div>
    </div>
  )
}
