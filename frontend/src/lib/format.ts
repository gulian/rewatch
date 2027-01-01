import i18n, { INTL_LOCALE, toLang } from '../i18n'

const locale = () => INTL_LOCALE[toLang(i18n.language)]

export const epCode = (season: number, number: number) =>
  `S${String(season).padStart(2, '0')}E${String(number).padStart(2, '0')}`

export const tmdbImage = (path: string | null, size: 'w185' | 'w342' | 'w780' = 'w342') =>
  path ? `https://image.tmdb.org/t/p/${size}${path}` : null

/** Design-style initial: leading article ignored ("The Office" → O). */
export const initial = (title: string) =>
  title
    .replace(/^(The|Le|La|Les|L')\s*/i, '')
    .charAt(0)
    .toUpperCase()

/** Poster fallback color, stable per title (muted palette from the design). */
const POSTER_COLORS = [
  '#1F7A6B', '#B07A3E', '#6E4A3A', '#36415F', '#7A5B2E', '#B2483A',
  '#5A3A45', '#4A6A8A', '#3E7C3A', '#5C5470', '#96692E', '#54452E',
]
export function posterColor(title: string) {
  let h = 0
  for (const c of title) h = (h * 31 + c.charCodeAt(0)) >>> 0
  return POSTER_COLORS[h % POSTER_COLORS.length]
}

export const minutesToDaysHours = (min: number) => {
  const days = Math.floor(min / 60 / 24)
  const hours = Math.floor((min / 60) % 24)
  return days > 0
    ? i18n.t('units.daysHours', { days, hours })
    : i18n.t('units.hoursMin', { hours, min: Math.floor(min % 60) })
}

export const runtimeLabel = (min: number | null) => {
  if (!min) return null
  const h = Math.floor(min / 60)
  return h > 0 ? i18n.t('units.hoursShort', { h, mm: String(min % 60).padStart(2, '0') }) : i18n.t('units.minutes', { min })
}

export const frDate = (d: string | Date, opts: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short', year: 'numeric' }) =>
  new Intl.DateTimeFormat(locale(), opts).format(new Date(d))

/**
 * A bare calendar date (`airDate`, `releaseDate`) as local midnight. These
 * serialise as UTC midnight, which is still the day before west of UTC, so they
 * must never reach `new Date()` or `frDate()` directly.
 */
export const calendarDate = (d: string) => new Date(`${d.slice(0, 10)}T00:00:00`)

/** The viewer's local day of an instant, as `<input type="date">` wants it. */
export const inputDay = (d: string | Date) => {
  const at = new Date(d)
  return [String(at.getFullYear()).padStart(4, '0'), String(at.getMonth() + 1).padStart(2, '0'), String(at.getDate()).padStart(2, '0')].join('-')
}

/** Moves an instant to another local day at the same local time, never past now. */
export function withDay(d: string, day: string) {
  const at = new Date(d)
  const [year, month, date] = day.split('-').map(Number)
  at.setFullYear(year, month - 1, date)
  return new Date(Math.min(at.getTime(), Date.now()))
}

/** A past day, with the year only when it is not the current one. */
export const pastDay = (d: string) =>
  frDate(d, {
    day: 'numeric',
    month: 'short',
    ...(new Date(d).getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }),
  })

/**
 * Clock time of an absolute instant, in the viewer's own zone — the only zone
 * they can plan around. `hour12` is left to the locale.
 *
 * Only ever call this on `knownAirInstant()`, never on a raw `airsAt`.
 */
export const clockTime = (d: Date) =>
  new Intl.DateTimeFormat(locale(), { hour: '2-digit', minute: '2-digit' }).format(d)

/**
 * "21:00" hung on the day it belongs to: "Today · 21:00", "Fri · 21:00",
 * "12 Jul · 21:00". A bare clock is only unambiguous on the calendar, where the
 * day is already the heading; everywhere else the day has to travel with it.
 *
 * The day is the one the *instant* falls on for the viewer, never `airDate` —
 * see `knownAirInstant()`.
 */
export function airTimeLabel(at: Date) {
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const target = new Date(at)
  target.setHours(0, 0, 0, 0)
  const diff = Math.round((target.getTime() - today.getTime()) / 86_400_000)
  const time = clockTime(at)
  if (diff === 0) return `${i18n.t('calendar.today')} · ${time}`
  if (diff === 1) return `${i18n.t('calendar.tomorrow')} · ${time}`
  // Inside the coming week the weekday is more legible than a date; past
  // episodes and anything further out get the date, with the year only when it
  // is not the current one.
  if (diff > 1 && diff < 7) return `${frDate(at, { weekday: 'short' })} · ${time}`
  const sameYear = at.getFullYear() === new Date().getFullYear()
  return `${frDate(at, { day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }) })} · ${time}`
}

/** "Today" / "Tomorrow" / "Sunday 12 July" (+ year when different) for the calendar. */
export function calendarDayLabel(date: Date): { label: string; sub: string; today: boolean; daysUntil: number | null } {
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const target = new Date(date)
  target.setHours(0, 0, 0, 0)
  const diff = Math.round((target.getTime() - today.getTime()) / 86_400_000)
  const sameYear = target.getFullYear() === today.getFullYear()
  const full = new Intl.DateTimeFormat(locale(), {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    ...(sameYear ? {} : { year: 'numeric' }),
  }).format(date)
  if (diff === 0) return { label: i18n.t('calendar.today'), sub: full, today: true, daysUntil: null }
  if (diff === 1) return { label: i18n.t('calendar.tomorrow'), sub: full, today: false, daysUntil: null }
  return { label: full.charAt(0).toUpperCase() + full.slice(1), sub: '', today: false, daysUntil: diff > 0 ? diff : null }
}
