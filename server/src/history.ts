import { appendFile, mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { config } from './config.js'
import { logger } from './logger.js'

/**
 * A single interaction record. Deliberately METADATA-ONLY — no message text or media.
 * Full content reaches your apps via webhooks; each app decides whether to persist it.
 */
export interface HistoryEntry {
	/** epoch milliseconds */
	t: number
	/** 'in' received, 'out' sent */
	dir: 'in' | 'out'
	/** chat/remote JID */
	chat: string
	/** message content type (e.g. conversation, imageMessage) */
	type: string
	/** message id */
	id?: string
	/** last known delivery/read status, when available */
	status?: string
}

const historyDir = (sessionId: string): string => join(config.dataDir, sessionId, 'history')
const dayFileName = (d: Date): string => `${d.toISOString().slice(0, 10)}.jsonl`

/** Append one metadata record for a session (no-op if history is disabled). */
export const appendHistory = async (sessionId: string, entry: HistoryEntry): Promise<void> => {
	if (!config.history.enabled) {
		return
	}

	try {
		const dir = historyDir(sessionId)
		await mkdir(dir, { recursive: true })
		await appendFile(join(dir, dayFileName(new Date(entry.t))), JSON.stringify(entry) + '\n')
	} catch (error) {
		logger.warn({ session: sessionId, err: (error as Error).message }, 'history append failed')
	}
}

/**
 * Append many metadata records at once (history sync). Grouped into ONE write per day
 * file — a full sync can carry tens of thousands of messages, and firing one
 * appendFile per message concurrently would exhaust file handles.
 */
export const appendHistoryBatch = async (sessionId: string, entries: HistoryEntry[]): Promise<void> => {
	if (!config.history.enabled || entries.length === 0) {
		return
	}

	const byDay = new Map<string, HistoryEntry[]>()
	for (const entry of entries) {
		const name = dayFileName(new Date(entry.t))
		const lines = byDay.get(name) ?? []
		lines.push(entry)
		byDay.set(name, lines)
	}

	try {
		const dir = historyDir(sessionId)
		await mkdir(dir, { recursive: true })
		for (const [name, dayEntries] of byDay) {
			// oldest → newest within the batch (history arrives newest-first)
			dayEntries.sort((a, b) => a.t - b.t)
			await appendFile(join(dir, name), dayEntries.map(e => JSON.stringify(e)).join('\n') + '\n')
		}
	} catch (error) {
		logger.warn({ session: sessionId, err: (error as Error).message }, 'history batch append failed')
	}
}

/** Apaga os registros das conversas que `fora` aponta (linha com crivo). */
export const purgeHistory = async (sessionId: string, fora: (chat: string) => boolean): Promise<void> => {
	const dir = historyDir(sessionId)
	const nomes = await readdir(dir).catch(() => [] as string[])
	for (const nome of nomes.filter(n => n.endsWith('.jsonl'))) {
		const caminho = join(dir, nome)
		const linhas = (await readFile(caminho, 'utf-8')).split('\n').filter(Boolean)
		const ficam = linhas.filter(l => {
			try {
				return !fora((JSON.parse(l) as HistoryEntry).chat)
			} catch {
				return false
			}
		})
		if (ficam.length === linhas.length) {
			continue
		}

		if (ficam.length) {
			await writeFile(caminho, ficam.join('\n') + '\n')
		} else {
			await unlink(caminho)
		}
	}
}

/** Message counts of one window (only numbers: no content, no contacts). */
export interface HistoryWindow {
	sent: number
	received: number
	/** distinct conversations with any message in the window */
	chats: number
}

export interface HistoryStats {
	today: HistoryWindow
	days7: HistoryWindow
	days30: HistoryWindow
	/** epoch ms of the newest message (either direction) */
	lastAt?: number
	lastSentAt?: number
	lastReceivedAt?: number
}

/**
 * Counts of the last 30 days (the retention window) for the panel: sent/received today,
 * in 7 and in 30 days. Messages are counted once (history sync can append a message that
 * was already recorded live) and Status (`status@broadcast`) is left out. "Today" is the
 * calendar day in `timeZone` (defaults to the server's).
 */
export const historyStats = async (sessionId: string, now = Date.now(), timeZone?: string): Promise<HistoryStats> => {
	const empty = (): HistoryWindow => ({ sent: 0, received: 0, chats: 0 })
	const stats: HistoryStats = { today: empty(), days7: empty(), days30: empty() }
	const dir = historyDir(sessionId)
	const cutoff30 = now - 30 * 86400_000
	const cutoff7 = now - 7 * 86400_000
	const dayKey = (t: number) => new Date(t).toLocaleDateString('en-CA', timeZone ? { timeZone } : undefined)
	const todayKey = dayKey(now)
	let files: string[]
	try {
		// one file per UTC day: take one extra day so the 30-day window is whole
		const first = dayFileName(new Date(cutoff30 - 86400_000))
		files = (await readdir(dir)).filter(f => f.endsWith('.jsonl') && f >= first)
	} catch {
		return stats
	}

	const seen = new Set<string>()
	const chats = { today: new Set<string>(), days7: new Set<string>(), days30: new Set<string>() }
	for (const file of files) {
		let text: string
		try {
			text = await readFile(join(dir, file), 'utf-8')
		} catch {
			continue
		}

		for (const line of text.split('\n')) {
			if (!line) {
				continue
			}

			let e: HistoryEntry
			try {
				e = JSON.parse(line) as HistoryEntry
			} catch {
				continue
			}

			if (!e || typeof e.t !== 'number' || e.t < cutoff30 || e.t > now + 60_000 || e.chat === 'status@broadcast') {
				continue
			}

			const key = e.id ? `${e.chat}|${e.id}` : undefined
			if (key) {
				if (seen.has(key)) {
					continue
				}

				seen.add(key)
			}

			const windows: (keyof typeof chats)[] = ['days30']
			if (e.t >= cutoff7) {
				windows.push('days7')
			}

			if (dayKey(e.t) === todayKey) {
				windows.push('today')
			}

			for (const w of windows) {
				stats[w][e.dir === 'out' ? 'sent' : 'received']++
				chats[w].add(e.chat)
			}

			stats.lastAt = Math.max(stats.lastAt ?? 0, e.t)
			if (e.dir === 'out') {
				stats.lastSentAt = Math.max(stats.lastSentAt ?? 0, e.t)
			} else {
				stats.lastReceivedAt = Math.max(stats.lastReceivedAt ?? 0, e.t)
			}
		}
	}

	stats.today.chats = chats.today.size
	stats.days7.chats = chats.days7.size
	stats.days30.chats = chats.days30.size
	return stats
}

/** Return the most recent metadata records for a session, newest first. */
export const queryHistory = async (sessionId: string, limit = 100): Promise<HistoryEntry[]> => {
	const dir = historyDir(sessionId)
	let files: string[]
	try {
		files = (await readdir(dir)).filter(f => f.endsWith('.jsonl')).sort().reverse()
	} catch {
		return []
	}

	const out: HistoryEntry[] = []
	for (const file of files) {
		if (out.length >= limit) {
			break
		}

		try {
			// A day file is NOT guaranteed chronological: history backfill appends older
			// messages after live ones (and WhatsApp sends history newest-first). Rank the
			// whole day by timestamp before taking from it.
			const entries: HistoryEntry[] = []
			for (const line of (await readFile(join(dir, file), 'utf-8')).split('\n')) {
				if (!line) {
					continue
				}

				try {
					entries.push(JSON.parse(line) as HistoryEntry)
				} catch {
					// skip malformed line
				}
			}

			entries.sort((a, b) => b.t - a.t)
			out.push(...entries.slice(0, limit - out.length))
		} catch {
			// skip unreadable file
		}
	}

	return out.sort((a, b) => b.t - a.t).slice(0, limit)
}

/**
 * Oldest known message (with an id) in any of the given chat JIDs. WhatsApp's
 * on-demand history fetch must be anchored on a message the device already has, so
 * this is the default anchor when the caller does not supply one. Day files are
 * scanned oldest first; within the first matching day the earliest entry wins.
 */
export const oldestForChat = async (sessionId: string, jids: string[]): Promise<HistoryEntry | undefined> => {
	const wanted = new Set(jids.filter(Boolean))
	if (wanted.size === 0) {
		return undefined
	}

	const dir = historyDir(sessionId)
	let files: string[]
	try {
		files = (await readdir(dir)).filter(f => f.endsWith('.jsonl')).sort()
	} catch {
		return undefined
	}

	for (const file of files) {
		let best: HistoryEntry | undefined
		try {
			const lines = (await readFile(join(dir, file), 'utf-8')).split('\n').filter(Boolean)
			for (const line of lines) {
				try {
					const entry = JSON.parse(line) as HistoryEntry
					if (entry.id && wanted.has(entry.chat) && (!best || entry.t < best.t)) {
						best = entry
					}
				} catch {
					// skip malformed line
				}
			}
		} catch {
			continue
		}

		if (best) {
			return best
		}
	}

	return undefined
}

/**
 * Oldest known message (with an id) PER CHAT across every stored day. These are the
 * anchors a history backfill pages backwards from — one full scan instead of one
 * `oldestForChat` scan per chat.
 */
export const oldestPerChat = async (sessionId: string): Promise<Map<string, HistoryEntry>> => {
	const out = new Map<string, HistoryEntry>()
	const dir = historyDir(sessionId)
	let files: string[]
	try {
		files = (await readdir(dir)).filter(f => f.endsWith('.jsonl'))
	} catch {
		return out
	}

	for (const file of files) {
		try {
			for (const line of (await readFile(join(dir, file), 'utf-8')).split('\n')) {
				if (!line) {
					continue
				}

				try {
					const entry = JSON.parse(line) as HistoryEntry
					const prev = out.get(entry.chat)
					if (entry.id && (!prev || entry.t < prev.t)) {
						out.set(entry.chat, entry)
					}
				} catch {
					// skip malformed line
				}
			}
		} catch {
			// skip unreadable file
		}
	}

	return out
}

/** Delete metadata files older than the retention window, across all sessions. */
export const cleanupHistory = async (): Promise<void> => {
	if (!config.history.enabled) {
		return
	}

	const cutoff = new Date(Date.now() - config.history.retentionDays * 86400_000)
	const cutoffName = dayFileName(cutoff)

	let sessions: string[]
	try {
		sessions = (await readdir(config.dataDir, { withFileTypes: true }))
			.filter(e => e.isDirectory())
			.map(e => e.name)
	} catch {
		return
	}

	for (const sessionId of sessions) {
		const dir = historyDir(sessionId)
		let files: string[]
		try {
			files = await readdir(dir)
		} catch {
			continue
		}

		for (const file of files) {
			// Filenames are YYYY-MM-DD.jsonl, so lexical comparison equals chronological.
			if (file.endsWith('.jsonl') && file < cutoffName) {
				await unlink(join(dir, file)).catch(() => undefined)
			}
		}
	}
}

let cleanupTimer: NodeJS.Timeout | undefined

/** Start the daily retention cleanup (runs once now, then every 24h). */
export const startHistoryCleanup = (): void => {
	if (!config.history.enabled || cleanupTimer) {
		return
	}

	void cleanupHistory()
	cleanupTimer = setInterval(() => void cleanupHistory(), 24 * 60 * 60 * 1000)
	cleanupTimer.unref?.()
}
