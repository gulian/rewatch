// Aggregated reads: "up next" home, calendar, per-user overlays for detail pages.
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { prisma } from '../lib/prisma.js'
import { Prisma } from '../generated/prisma/client.js'
import { localizeEpisodes, localizeMovies, localizeShows } from '../lib/catalog.js'
import { FALLBACK_EPISODE_MIN } from '../lib/runtimes.js'
import { airedSql, userToday } from '../lib/airing.js'

const idParam = z.object({ id: z.coerce.number().int().positive() })

type NextEpisodeRow = {
  show_tmdb_id: number
  episode_id: number
  season: number
  number: number
  episode_name: string | null
  air_date: Date | null
  airs_at: Date | null
  airs_at_source: string | null
  season_remaining: bigint
  total_remaining: bigint
  season_remaining_minutes: bigint | null
  total_remaining_minutes: bigint | null
  more_in_season: boolean
  last_watched_at: Date | null
}

export default async function libraryRoutes(app: FastifyInstance) {
  // "Up next" home: next episode per followed show + movie watchlist.
  app.get('/api/watchlist', { preHandler: app.requireAuth }, async (request) => {
    const userId = request.user!.id

    // Per followed show (WATCHING): first aired unwatched episode (specials excluded),
    // episodes remaining in its season / overall, and last activity for sorting.
    const rows = await prisma.$queryRaw<NextEpisodeRow[]>(Prisma.sql`
      WITH aired AS (
        SELECT e.*
        FROM episodes e
        JOIN follows f ON f.show_tmdb_id = e.show_tmdb_id
        WHERE f.user_id = ${userId} AND f.state = 'WATCHING'
          AND e.season > 0 AND ${airedSql('e')}
      ),
      unseen AS (
        SELECT a.* FROM aired a
        WHERE NOT EXISTS (
          SELECT 1 FROM watch_events w
          WHERE w.user_id = ${userId} AND w.episode_id = a.id
        )
      ),
      next_ep AS (
        SELECT DISTINCT ON (show_tmdb_id) *
        FROM unseen ORDER BY show_tmdb_id, season, number
      ),
      -- Single-pass aggregates instead of per-row correlated subqueries.
      counts AS (
        SELECT u.show_tmdb_id,
          count(*) AS total_remaining,
          count(*) FILTER (WHERE u.season = n.season) AS season_remaining,
          -- Same aggregate pass as the counts: the time left is the counts
          -- weighted by episode runtime, so both always describe the same set.
          sum(COALESCE(u.runtime, ${FALLBACK_EPISODE_MIN})) AS total_remaining_minutes,
          sum(COALESCE(u.runtime, ${FALLBACK_EPISODE_MIN})) FILTER (WHERE u.season = n.season)
            AS season_remaining_minutes
        FROM unseen u
        JOIN next_ep n USING (show_tmdb_id)
        GROUP BY u.show_tmdb_id
      ),
      -- Does the season continue past the next episode? Deliberately read from
      -- episodes, not from the aired CTE: an episode that merely exists — even
      -- with no air date yet — proves the next one is not the season finale.
      -- Counting only aired episodes calls every caught-up week a finale.
      ahead AS (
        SELECT n.show_tmdb_id,
          EXISTS (
            SELECT 1 FROM episodes e
            WHERE e.show_tmdb_id = n.show_tmdb_id
              AND e.season = n.season AND e.number > n.number
          ) AS more_in_season
        FROM next_ep n
      ),
      activity AS (
        SELECT e.show_tmdb_id, max(w.watched_at) AS last_watched_at
        FROM watch_events w
        JOIN episodes e ON e.id = w.episode_id
        WHERE w.user_id = ${userId}
        GROUP BY e.show_tmdb_id
      )
      SELECT
        n.show_tmdb_id, n.id AS episode_id, n.season, n.number,
        n.name AS episode_name, n.air_date, n.airs_at, n.airs_at_source,
        c.season_remaining, c.total_remaining,
        c.season_remaining_minutes, c.total_remaining_minutes,
        h.more_in_season, a.last_watched_at
      FROM next_ep n
      JOIN counts c USING (show_tmdb_id)
      JOIN ahead h USING (show_tmdb_id)
      LEFT JOIN activity a USING (show_tmdb_id)
      ORDER BY a.last_watched_at DESC NULLS LAST
    `)

    const lang = request.user!.language
    const shows = await localizeShows(
      await prisma.show.findMany({ where: { tmdbId: { in: rows.map((r) => r.show_tmdb_id) } } }),
      lang,
    )
    const showById = new Map(shows.map((s) => [s.tmdbId, s]))
    const nextEpNames = new Map(
      (
        await localizeEpisodes(
          rows.map((r) => ({ id: r.episode_id, name: r.episode_name })),
          lang,
        )
      ).map((e) => [e.id, e.name]),
    )

    const entries = await prisma.movieWatchlistEntry.findMany({
      where: { userId },
      include: { movie: true },
      orderBy: { addedAt: 'desc' },
    })
    const movies = await localizeMovies(entries.filter((m) => m.state === 'FOR_LATER').map((m) => m.movie), lang)
    const archivedMovies = await localizeMovies(entries.filter((m) => m.state === 'ARCHIVED').map((m) => m.movie), lang)

    return {
      shows: rows.map((r) => ({
        show: showById.get(r.show_tmdb_id),
        nextEpisode: {
          id: r.episode_id,
          season: r.season,
          number: r.number,
          name: nextEpNames.get(r.episode_id) ?? r.episode_name,
          airDate: r.air_date,
          // Carried so the card can say when it aired; only meaningful together,
          // the source being what tells a broadcast time from the end-of-day bound.
          airsAt: r.airs_at,
          airsAtSource: r.airs_at_source,
        },
        // Counts stay aired-only — they answer "how much can I watch now?".
        // Whether this is the finale is a fact about the season, not about
        // what has been broadcast so far, so it gets its own flag.
        seasonRemaining: Number(r.season_remaining),
        totalRemaining: Number(r.total_remaining),
        seasonRemainingMinutes: Number(r.season_remaining_minutes ?? 0),
        totalRemainingMinutes: Number(r.total_remaining_minutes ?? 0),
        isSeasonFinale: !r.more_in_season,
        lastWatchedAt: r.last_watched_at,
      })),
      movies,
      archivedMovies,
    }
  })

  // "Watched" library view: finished shows (ended + fully seen) and watched movies.
  app.get('/api/library/watched', { preHandler: app.requireAuth }, async (request) => {
    const userId = request.user!.id
    const lang = request.user!.language

    const showRows = await prisma.$queryRaw<{ show_tmdb_id: number; last_watched_at: Date | null }[]>(Prisma.sql`
      WITH counts AS (
        SELECT f.show_tmdb_id,
          (SELECT count(*) FROM episodes e
            WHERE e.show_tmdb_id = f.show_tmdb_id AND e.season > 0 AND ${airedSql('e')}) AS aired,
          (SELECT count(DISTINCT w.episode_id) FROM watch_events w
            JOIN episodes e ON e.id = w.episode_id
            WHERE w.user_id = ${userId} AND e.show_tmdb_id = f.show_tmdb_id
              AND e.season > 0 AND ${airedSql('e')}) AS seen,
          (SELECT max(w.watched_at) FROM watch_events w
            JOIN episodes e ON e.id = w.episode_id
            WHERE w.user_id = ${userId} AND e.show_tmdb_id = f.show_tmdb_id) AS last_watched_at
        FROM follows f
        JOIN shows s ON s.tmdb_id = f.show_tmdb_id
        WHERE f.user_id = ${userId} AND s.status IN ('Ended', 'Canceled')
      )
      SELECT show_tmdb_id, last_watched_at FROM counts
      WHERE aired > 0 AND seen = aired
      ORDER BY last_watched_at DESC NULLS LAST
    `)
    const showById = new Map(
      (
        await localizeShows(
          await prisma.show.findMany({ where: { tmdbId: { in: showRows.map((r) => r.show_tmdb_id) } } }),
          lang,
        )
      ).map((s) => [s.tmdbId, s]),
    )

    const movieRows = await prisma.$queryRaw<{ movie_id: number; last_watched_at: Date }[]>(Prisma.sql`
      SELECT w.movie_id, max(w.watched_at) AS last_watched_at
      FROM watch_events w
      WHERE w.user_id = ${userId} AND w.movie_id IS NOT NULL
      GROUP BY w.movie_id
      ORDER BY last_watched_at DESC
    `)
    const movieById = new Map(
      (
        await localizeMovies(
          await prisma.movie.findMany({ where: { tmdbId: { in: movieRows.map((r) => r.movie_id) } } }),
          lang,
        )
      ).map((m) => [m.tmdbId, m]),
    )

    return {
      finishedShows: showRows
        .filter((r) => showById.has(r.show_tmdb_id))
        .map((r) => ({ ...showById.get(r.show_tmdb_id)!, lastWatchedAt: r.last_watched_at })),
      movies: movieRows
        .filter((r) => movieById.has(r.movie_id))
        .map((r) => ({ ...movieById.get(r.movie_id)!, lastWatchedAt: r.last_watched_at })),
    }
  })

  // "Your shows" (search + library): follows with watched/aired progress.
  app.get('/api/library/shows', { preHandler: app.requireAuth }, async (request) => {
    const userId = request.user!.id
    const rows = await prisma.$queryRaw<
      {
        show_tmdb_id: number
        state: string
        is_favorite: boolean | null
        watched: bigint
        aired: bigint
        last_watched_at: Date | null
      }[]
    >(Prisma.sql`
      SELECT f.show_tmdb_id, f.state,
        (fav.user_id IS NOT NULL) AS is_favorite,
        (SELECT count(DISTINCT w.episode_id) FROM watch_events w
          JOIN episodes e ON e.id = w.episode_id
          WHERE w.user_id = ${userId} AND e.show_tmdb_id = f.show_tmdb_id AND e.season > 0) AS watched,
        (SELECT count(*) FROM episodes e
          WHERE e.show_tmdb_id = f.show_tmdb_id AND e.season > 0 AND ${airedSql('e')}) AS aired,
        (SELECT max(w.watched_at) FROM watch_events w
          JOIN episodes e ON e.id = w.episode_id
          WHERE w.user_id = ${userId} AND e.show_tmdb_id = f.show_tmdb_id) AS last_watched_at
      FROM follows f
      LEFT JOIN favorites fav ON fav.user_id = f.user_id
        AND fav.target = 'SHOW' AND fav.target_ref = f.show_tmdb_id
      WHERE f.user_id = ${userId}
      ORDER BY last_watched_at DESC NULLS LAST
    `)
    const shows = await localizeShows(
      await prisma.show.findMany({ where: { tmdbId: { in: rows.map((r) => r.show_tmdb_id) } } }),
      request.user!.language,
    )
    const byId = new Map(shows.map((s) => [s.tmdbId, s]))
    return rows.map((r) => ({
      show: byId.get(r.show_tmdb_id),
      state: r.state,
      isFavorite: r.is_favorite === true,
      watched: Number(r.watched),
      aired: Number(r.aired),
    }))
  })

  // Calendar: upcoming episodes for followed shows (all except ARCHIVED).
  app.get('/api/calendar', { preHandler: app.requireAuth }, async (request) => {
    const query = z.object({ days: z.coerce.number().int().min(1).max(90).default(30) }).parse(request.query ?? {})
    const until = new Date(Date.now() + query.days * 24 * 60 * 60 * 1000)
    // A schedule, not an aired gate: it lists broadcast dates, so it filters and
    // groups on air_date and only needs "today" resolved in the viewer's own
    // zone. (The previous boundary used the Node process timezone, which put the
    // calendar a day out for anyone whose server was not on UTC.)
    const from = await userToday(prisma, request.user!.timezone)

    const episodes = await prisma.episode.findMany({
      where: {
        airDate: { gte: from, lte: until },
        season: { gt: 0 },
        show: { follows: { some: { userId: request.user!.id, state: { not: 'ARCHIVED' } } } },
      },
      include: { show: { select: { tmdbId: true, name: true, posterPath: true, network: true } } },
      orderBy: [{ airDate: 'asc' }, { showTmdbId: 'asc' }, { number: 'asc' }],
    })
    const lang = request.user!.language
    const localized = await localizeEpisodes(episodes, lang)
    const showNames = new Map(
      (await localizeShows(episodes.map((e) => e.show), lang)).map((s) => [s.tmdbId, s.name]),
    )
    return localized.map((e) => ({ ...e, show: { ...e.show, name: showNames.get(e.show.tmdbId) ?? e.show.name } }))
  })

  // Per-user overlay for a show page: follow, rating, watched episodes.
  app.get('/api/shows/:id/user', { preHandler: app.requireAuth }, async (request, reply) => {
    const params = idParam.safeParse(request.params)
    if (!params.success) return reply.code(400).send({ error: 'invalid_id' })
    const userId = request.user!.id

    const [follow, rating, favorite, watched] = await Promise.all([
      prisma.follow.findUnique({
        where: { userId_showTmdbId: { userId, showTmdbId: params.data.id } },
      }),
      prisma.rating.findUnique({
        where: { userId_target_targetRef: { userId, target: 'SHOW', targetRef: params.data.id } },
      }),
      prisma.favorite.findUnique({
        where: { userId_target_targetRef: { userId, target: 'SHOW', targetRef: params.data.id } },
      }),
      prisma.watchEvent.findMany({
        where: { userId, episode: { showTmdbId: params.data.id } },
        orderBy: { watchedAt: 'asc' },
        select: { id: true, watchedAt: true, episodeId: true },
      }),
    ])

    return {
      follow,
      rating: rating?.value ?? null,
      isFavorite: favorite !== null,
      watchedEpisodeIds: [...new Set(watched.map((w) => w.episodeId))],
      watches: watched,
    }
  })

  // Best of the library: favorites and top ratings, shows and movies mixed.
  app.get('/api/library/highlights', { preHandler: app.requireAuth }, async (request) => {
    const userId = request.user!.id
    const lang = request.user!.language
    const [favorites, ratings] = await Promise.all([
      prisma.favorite.findMany({ where: { userId }, orderBy: { addedAt: 'desc' } }),
      prisma.rating.findMany({
        where: { userId, target: { in: ['SHOW', 'MOVIE'] } },
        orderBy: [{ value: 'desc' }, { ratedAt: 'desc' }],
        take: 24,
      }),
    ])

    const showIds = new Set<number>()
    const movieIds = new Set<number>()
    for (const item of [...favorites, ...ratings]) {
      if (item.target === 'SHOW') showIds.add(item.targetRef)
      else if (item.target === 'MOVIE') movieIds.add(item.targetRef)
    }
    const [shows, movies] = await Promise.all([
      localizeShows(await prisma.show.findMany({ where: { tmdbId: { in: [...showIds] } } }), lang),
      localizeMovies(await prisma.movie.findMany({ where: { tmdbId: { in: [...movieIds] } } }), lang),
    ])
    const showById = new Map(shows.map((s) => [s.tmdbId, s]))
    const movieById = new Map(movies.map((m) => [m.tmdbId, m]))

    const card = (target: 'SHOW' | 'MOVIE', ref: number) => {
      if (target === 'SHOW') {
        const s = showById.get(ref)
        return s ? { kind: 'show' as const, tmdbId: ref, title: s.name, posterPath: s.posterPath } : null
      }
      const m = movieById.get(ref)
      return m ? { kind: 'movie' as const, tmdbId: ref, title: m.title, posterPath: m.posterPath } : null
    }

    return {
      favorites: favorites.map((f) => card(f.target as 'SHOW' | 'MOVIE', f.targetRef)).filter(Boolean),
      topRated: ratings
        .map((r) => {
          const c = card(r.target as 'SHOW' | 'MOVIE', r.targetRef)
          return c ? { ...c, rating: r.value } : null
        })
        .filter(Boolean),
    }
  })

  // Per-user overlay for a movie page: viewings, watchlist, rating.
  app.get('/api/movies/:id/user', { preHandler: app.requireAuth }, async (request, reply) => {
    const params = idParam.safeParse(request.params)
    if (!params.success) return reply.code(400).send({ error: 'invalid_id' })
    const userId = request.user!.id

    const [events, entry, rating, favorite] = await Promise.all([
      prisma.watchEvent.findMany({
        where: { userId, movieId: params.data.id },
        orderBy: { watchedAt: 'asc' },
        select: { id: true, watchedAt: true },
      }),
      prisma.movieWatchlistEntry.findUnique({
        where: { userId_movieTmdbId: { userId, movieTmdbId: params.data.id } },
      }),
      prisma.rating.findUnique({
        where: { userId_target_targetRef: { userId, target: 'MOVIE', targetRef: params.data.id } },
      }),
      prisma.favorite.findUnique({
        where: { userId_target_targetRef: { userId, target: 'MOVIE', targetRef: params.data.id } },
      }),
    ])

    return {
      watchedAts: events.map((e) => e.watchedAt),
      watches: events,
      watchlistState: entry?.state ?? null,
      rating: rating?.value ?? null,
      isFavorite: favorite !== null,
    }
  })
}
