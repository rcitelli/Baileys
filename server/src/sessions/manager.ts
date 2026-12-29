import { EventEmitter } from 'node:events'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Boom } from '@hapi/boom'
import { config } from '../config.js'
import { logger } from '../logger.js'
import { ALL_WEBHOOK_EVENTS, type CreateSessionInput, type SessionMeta, type WebhookEvent } from '../types.js'
import { purgeHistory } from '../history.js'
import { purgeChaves } from './chaves.js'
import { apelidosVivos, liberada, normalizarLiberados } from './crivo.js'
import { Session, type SessionPaths } from './session.js'

const META_FILE = 'meta.json'
const AUTH_DIR = 'auth'
/** Tenant-facing (local) session id */
const ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/
/** Full namespaced id, e.g. "elo-financeiro__vendas" — also the on-disk folder name */
const FULL_ID_PATTERN = /^[a-zA-Z0-9_-]{1,120}$/

const pathsFor = (id: string): SessionPaths => {
	const root = join(config.dataDir, id)
	return { root, authDir: join(root, AUTH_DIR), metaFile: join(root, META_FILE) }
}

/**
 * Owns the full set of Session objects, persists their metadata, and re-hydrates
 * everything from disk on boot so a server restart transparently resumes sessions.
 * Emits 'update' (bubbled from any session) so the SSE layer can broadcast changes.
 */
const WATCHDOG_INTERVAL_MS = 60 * 1000

export class SessionManager extends EventEmitter {
	private readonly sessions = new Map<string, Session>()
	private readonly gravando = new Map<string, Promise<void>>()
	private watchdogTimer?: NodeJS.Timeout

	async init(): Promise<void> {
		await mkdir(config.dataDir, { recursive: true })

		let entries: string[] = []
		try {
			entries = (await readdir(config.dataDir, { withFileTypes: true }))
				.filter(entry => entry.isDirectory())
				.map(entry => entry.name)
		} catch (error) {
			logger.error({ err: (error as Error).message }, 'failed to scan data dir')
		}

		for (const id of entries) {
			try {
				const meta = await this.readMeta(id)
				if (!meta) {
					continue
				}

				const session = this.instantiate(meta)
				if (config.session.autostart) {
					void session.start()
				}
			} catch (error) {
				logger.error({ session: id, err: (error as Error).message }, 'failed to restore session')
			}
		}

		logger.info({ count: this.sessions.size }, 'sessions restored from disk')

		// Every minute, make sure each dropped session is actually trying to reconnect.
		this.watchdogTimer = setInterval(() => {
			for (const session of this.list()) {
				session.watchdog()
			}
		}, WATCHDOG_INTERVAL_MS)
		this.watchdogTimer.unref()
	}

	private async readMeta(id: string): Promise<SessionMeta | undefined> {
		try {
			const raw = await readFile(pathsFor(id).metaFile, 'utf-8')
			const meta = JSON.parse(raw) as SessionMeta
			// Migrate pre-multitenant sessions: no owner, local id == global id (operator-owned).
			if (!meta.localId) {
				meta.localId = meta.id
			}

			// Marcação do crivo estragada: segue ligado, sem ninguém liberado.
			if ('crivo' in meta && meta.crivo !== undefined) {
				const liberados = normalizarLiberados(meta.crivo?.liberados)
				meta.crivo = { liberados, apelidos: apelidosVivos(meta.crivo?.apelidos, liberados) }
			}

			return meta
		} catch {
			return undefined
		}
	}

	private async writeMeta(meta: SessionMeta): Promise<void> {
		const { root, metaFile } = pathsFor(meta.id)
		await mkdir(root, { recursive: true })
		await writeFile(`${metaFile}.tmp`, JSON.stringify(meta, null, 2))
		await rename(`${metaFile}.tmp`, metaFile)
	}

	private instantiate(meta: SessionMeta): Session {
		const session = new Session(meta, pathsFor(meta.id))
		session.on('update', () => {
			void this.persist(session).catch(() => undefined)
			this.emit('update', session.id)
		})
		this.sessions.set(meta.id, session)
		return session
	}

	private async persist(session: Session): Promise<void> {
		// Uma gravação por vez e sempre com o estado atual: duas ao mesmo tempo podiam deixar no
		// disco a versão antiga (sem o crivo, por exemplo).
		const vez = (this.gravando.get(session.id) ?? Promise.resolve())
			.catch(() => undefined)
			.then(() => this.writeMeta(session.getMeta()))
		this.gravando.set(session.id, vez)
		await vez
	}

	list(): Session[] {
		return [...this.sessions.values()]
	}

	get(id: string): Session {
		const session = this.sessions.get(id)
		if (!session) {
			throw new Boom(`Session '${id}' not found`, { statusCode: 404 })
		}

		return session
	}

	has(id: string): boolean {
		return this.sessions.has(id)
	}

	/** Sessions owned by a given empresa (tenant). */
	listForTenant(appId: string): Session[] {
		return this.list().filter(s => s.getMeta().ownerAppId === appId)
	}

	private normalizeEvents(events?: WebhookEvent[]): WebhookEvent[] {
		if (!events || events.length === 0) {
			return ['connection.update', 'messages.upsert']
		}

		return events.filter(event => ALL_WEBHOOK_EVENTS.includes(event))
	}

	async create(input: CreateSessionInput): Promise<Session> {
		const localId = input.id?.trim() || `sess-${Date.now().toString(36)}`
		if (!ID_PATTERN.test(localId)) {
			throw new Boom('Invalid session id — use letters, numbers, - and _ (max 64 chars)', {
				statusCode: 400
			})
		}

		// Namespace by empresa slug so tenants have isolated id spaces on disk and in the API.
		const owner =
			input.ownerAppId && input.ownerSlug ? { appId: input.ownerAppId, slug: input.ownerSlug } : undefined
		const id = owner ? `${owner.slug}__${localId}` : localId
		if (!FULL_ID_PATTERN.test(id)) {
			throw new Boom('Session id too long after namespacing', { statusCode: 400 })
		}

		if (this.sessions.has(id)) {
			throw new Boom(`Session '${localId}' already exists`, { statusCode: 409 })
		}

		const now = new Date().toISOString()
		const meta: SessionMeta = {
			id,
			localId,
			ownerAppId: owner?.appId,
			ownerSlug: owner?.slug,
			name: input.name?.trim() || localId,
			webhookUrl: input.webhookUrl?.trim() || undefined,
			webhookEvents: this.normalizeEvents(input.webhookEvents),
			...(input.crivo ? { crivo: { liberados: [] } } : {}),
			createdAt: now,
			updatedAt: now
		}

		await this.writeMeta(meta)
		const session = this.instantiate(meta)
		if (input.crivo) {
			session.setConhecidos(input.conhecidos)
		}

		await session.start()
		return session
	}

	async update(
		id: string,
		patch: Partial<Pick<SessionMeta, 'name' | 'webhookUrl' | 'webhookEvents'>>
	): Promise<Session> {
		const session = this.get(id)
		const next = { ...patch }
		if (next.webhookEvents) {
			next.webhookEvents = this.normalizeEvents(next.webhookEvents)
		}

		session.updateMeta(next)
		await this.persist(session)
		return session
	}

	/**
	 * Liga/desliga o crivo e troca a lista de conversas liberadas (sempre a lista inteira).
	 * Ao ligar, apaga o registro local que a sessão já tinha; ao tirar alguém da lista, apaga
	 * o registro daquela conversa.
	 */
	async setCrivo(id: string, ativo: boolean, liberados: unknown): Promise<Session> {
		const session = this.get(id)
		const antes = session.getMeta().crivo
		const lista = normalizarLiberados(liberados)
		session.setCrivo(ativo ? { liberados: lista, apelidos: apelidosVivos(antes?.apelidos, lista) } : undefined)
		await session.completarApelidos()
		const depois = session.getMeta().crivo
		await this.persist(session)
		if (depois) {
			await purgeHistory(id, chat => !liberada(depois, chat))
			await purgeChaves(pathsFor(id).authDir, depois)
		}

		if (!antes !== !depois && !['idle', 'logged_out'].includes(session.getInfo().status)) {
			await this.restart(id) // o registro da biblioteca muda junto com o crivo
		}

		return session
	}

	async restart(id: string): Promise<Session> {
		const session = this.get(id)
		await session.stop()
		await session.start()
		return session
	}

	async logout(id: string): Promise<void> {
		await this.get(id).logout()
	}

	/** Log out (best-effort), stop the socket, and delete all on-disk data for the session. */
	async delete(id: string): Promise<void> {
		const session = this.get(id)
		await session.logout().catch(() => undefined)
		await session.stop().catch(() => undefined)
		this.sessions.delete(id)

		try {
			await rm(pathsFor(id).root, { recursive: true, force: true })
		} catch (error) {
			logger.warn({ session: id, err: (error as Error).message }, 'failed to remove session files')
		}
	}

	async shutdown(): Promise<void> {
		if (this.watchdogTimer) {
			clearInterval(this.watchdogTimer)
			this.watchdogTimer = undefined
		}

		await Promise.all(this.list().map(session => session.stop().catch(() => undefined)))
	}
}
