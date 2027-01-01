import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { rm } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { Boom } from '@hapi/boom'
import makeWASocket, {
	type AnyMessageContent,
	type BaileysEventMap,
	Browsers,
	type ConnectionState,
	decryptMediaRetryData,
	DisconnectReason,
	downloadAndProcessHistorySyncNotification,
	encryptMediaRetryRequest,
	generateMessageIDV2,
	generateWAMessageFromContent,
	getContentType,
	isJidGroup,
	isJidStatusBroadcast,
	isLidUser,
	isPnUser,
	jidNormalizedUser,
	makeCacheableSignalKeyStore,
	proto,
	type MiscMessageGenerationOptions,
	useMultiFileAuthState,
	type WAMessage,
	type WAMessageKey,
	type WASocket
} from '../wa.js'
import QRCode from 'qrcode'
import { config } from '../config.js'
import {
	appendHistory,
	appendHistoryBatch,
	type HistoryEntry,
	historyStats,
	oldestForChat,
	oldestPerChat,
	queryHistory
} from '../history.js'
import {
	buildInteractive,
	extractInteractiveReply,
	type InteractiveReply,
	type InteractiveSpec,
	resolveRecipe
} from '../interactive.js'
import { logger } from '../logger.js'
import { resolveWaVersion } from '../system.js'
import type { AndamentoComparacao, SessionInfo, SessionMeta, SessionStatus, WebhookEvent } from '../types.js'
import { dispatchWebhook } from '../webhooks/dispatcher.js'
import { aprenderApelido, conversaNova, deveIgnorar, enderecos, filtrarChaves, filtrarEventos, liberada } from './crivo.js'
import { registroMudo } from './diagnostico.js'
import { type Conversa, conversasDoPacote, nomes, type Pacote, PACOTES_INICIAIS, PUSH_NAME } from './sugestoes.js'
import { summarizeMessage } from './serialize.js'

/** Quanto se espera o celular reenviar um arquivo (ele o sobe inteiro antes de responder). */
const REENVIO_MS = 40_000

interface ContactLite {
	id: string
	name?: string
	notify?: string
}
interface ChatLite {
	id: string
	name?: string
	unread?: number
	ts?: number
}

/** Minimal shape of a WAMessage as it arrives in upsert/history events. */
interface RawMessage {
	key?: { id?: string; remoteJid?: string; fromMe?: boolean; participant?: string }
	message?: Record<string, unknown>
	messageTimestamp?: number | string | { toNumber?: () => number; low?: number }
	status?: number
}

/** Shape of Baileys' `messaging-history.set` payload (the parts the server touches). */
interface HistorySetData {
	messages?: RawMessage[]
	chats?: Array<{ id?: string; name?: string; conversationTimestamp?: number }>
	contacts?: Array<{ id?: string; name?: string; notify?: string }>
	syncType?: number
	progress?: number | null
	isLatest?: boolean
	chunkOrder?: number | null
	peerDataRequestSessionId?: string | null
}

/** Baileys' WebMessageInfo.Status, by number. */
const STATUS_NAMES: Record<number, string> = { 0: 'error', 1: 'pending', 2: 'server', 3: 'delivered', 4: 'read', 5: 'read' }
const STATUS_RANK: Record<string, number> = { sending: 0, sent: 1, pending: 1, server: 2, delivered: 3, read: 4, error: 5 }

/** How many interactive sends/clicks each session keeps for the test panel. */
const INTERACTIVE_LOG_SIZE = 100

/** One line of the interactive test log: a send (and its receipts) or a click. */
export interface InteractiveLogEntry {
	at: string
	dir: 'out' | 'in'
	chat: string
	/** WhatsApp message id */
	id?: string
	kind?: string
	recipe?: string
	/** out: sent → server → delivered → read, or error */
	status?: string
	statusAt?: string
	error?: string
	/** in: the normalised click */
	reply?: InteractiveReply
	/** in: who clicked (participant in groups) */
	from?: string
}

/** Anchor for an on-demand history fetch: a message the linked device already has. */
export interface HistoryAnchor {
	id: string
	fromMe: boolean
	/** message timestamp in SECONDS (as in WAMessage.messageTimestamp) */
	timestamp: number
	/** chat JID the anchor belongs to (pn or lid) */
	remoteJid?: string
}

/** WhatsApp caps each on-demand history request at 50 messages. */
const MAX_ON_DEMAND = 50
/** Quanto tempo a lista do celular e a agenda ficam na memória (os pacotes chegam em minutos). */
const VALIDADE_LISTA_MS = 6 * 60 * 60 * 1000
/** A coleção do WhatsApp em que ficam os nomes salvos na agenda. */
const AGENDA = 'critical_unblock_low'
/** Espera do celular pela mensagem de referência do histórico (ver `pedirAncora`). */
const ESPERA_ANCORA_MS = 12_000
/** syncType of an on-demand (single chat) history reply */
const SYNC_ON_DEMAND = 6

export interface ReadHistoryOptions {
	/** messages per page (1-50, default 50) */
	count?: number
	/** oldest message the caller already has; default: oldest known to the server */
	anchor?: HistoryAnchor
	/** keep paging back until the start of the chat / limits */
	full?: boolean
	/** page cap when `full` (default 20, max 200) */
	maxPages?: number
	/** stop once messages are older than this many days (0/undefined = no limit) */
	days?: number
	/** also return the anchor message itself (the phone only sends what is OLDER than it) */
	includeAnchor?: boolean
	/** marca do que vai ao webhook (padrão `card`) */
	origin?: 'card' | 'arquivo'
}

export interface ReadHistoryResult {
	chat: string
	/** anchor the read started from */
	anchor: HistoryAnchor
	messages: ReturnType<typeof summarizeMessage>[]
	/** pass back as `anchor` to continue further back */
	nextCursor?: HistoryAnchor
	hasMore: boolean
	/** true when the start of the conversation was reached */
	complete: boolean
	pages: number
	stoppedReason: 'single-page' | 'start-of-chat' | 'page-limit' | 'days' | 'time-budget' | 'timeout'
}

/** Who asked for an on-demand history reply — echoed on the forwarded batches. */
/** `arquivo`: conversa antiga trazida em massa, que o app só guarda (sem card e sem IA). */
export type HistoryOrigin = 'card' | 'backfill' | 'arquivo'
/** A resposta atrasada de um pedido `arquivo` ainda sai marcada por este tempo. */
const ATRASO_ARQUIVO_MS = 12 * 3_600_000

interface PendingOnDemand {
	origin: HistoryOrigin
	/** chat JIDs the reply may be keyed under (pn and lid) */
	jids: Set<string>
	requestId?: string
	at: number
	resolve?: (messages: RawMessage[]) => void
}

/** Full-history request sent to the phone (FULL_HISTORY_SYNC_ON_DEMAND). */
export interface FullSyncStatus {
	requestId: string
	requestedAt: string
	days?: number
	/** phone's answer: REQUEST_SUCCESS, DECLINED_SHARING_HISTORY, ERROR_REQUEST_ON_NON_SMB_PRIMARY, ... */
	response?: string
	respondedAt?: string
}

/** Progress of the chat-by-chat backfill job. */
export interface BackfillStatus {
	running: boolean
	startedAt?: string
	finishedAt?: string
	days: number
	chats: number
	chatsDone: number
	requests: number
	messages: number
	timeouts: number
	current?: string
	stoppedReason?: string
}

const IGNORED_CHAT = (jid: string) =>
	jid.endsWith('@g.us') || jid.endsWith('@broadcast') || jid.endsWith('@newsletter') || jid.startsWith('status@')

/** Seconds from a (possibly Long / string) protobuf timestamp. */
const tsSeconds = (raw: RawMessage['messageTimestamp']): number | undefined => {
	if (typeof raw === 'number') {
		return raw
	}

	if (typeof raw === 'string' && raw.trim() && Number.isFinite(Number(raw))) {
		return Number(raw)
	}

	if (raw && typeof raw === 'object') {
		const n = raw.toNumber?.() ?? raw.low
		return typeof n === 'number' ? n : undefined
	}

	return undefined
}

/**
 * Reconnect delay. The first retry is quick (3 s) and doubles up to 60 s, with jitter,
 * so an outage on WhatsApp's side is not hammered (a reconnect storm can get the number
 * flagged) while a one-off drop still comes back in seconds.
 */
const RECONNECT_BASE_MS = 3000
const RECONNECT_MAX_MS = 60_000
/** Another client took over this login (440): back off hard instead of fighting it. */
const RECONNECT_REPLACED_MS = 2 * 60_000
/** 403 (forbidden / number restricted): retrying fast cannot help. */
const RECONNECT_FORBIDDEN_MS = 5 * 60_000

/** After pairing, WhatsApp asks for a restart (515) and rejects the new login if it waits. */
const RECONNECT_RESTART_REQUIRED_MS = 500

export function reconnectDelay(attempt: number, statusCode?: number, random: () => number = Math.random): number {
	if (statusCode === DisconnectReason.restartRequired) {
		return RECONNECT_RESTART_REQUIRED_MS
	}

	if (statusCode === DisconnectReason.connectionReplaced) {
		return RECONNECT_REPLACED_MS
	}

	if (statusCode === DisconnectReason.forbidden) {
		return RECONNECT_FORBIDDEN_MS
	}

	const base = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** Math.max(0, attempt))
	return Math.round(base * (0.8 + 0.4 * random()))
}
/** A `start()` still running after this long is considered hung (see `watchdog`). */
const START_HUNG_MS = 2 * 60 * 1000

export interface SessionPaths {
	root: string
	authDir: string
	metaFile: string
}

/**
 * Wraps a single Baileys socket: owns its auth state, connection lifecycle,
 * QR capture, webhook fan-out, and message sending for one WhatsApp account.
 * Emits 'update' whenever its public status/QR changes (used by the SSE stream).
 */
export class Session extends EventEmitter {
	readonly id: string
	private meta: SessionMeta
	private readonly paths: SessionPaths
	private sock?: WASocket
	private saveCreds?: () => Promise<void>

	private status: SessionStatus = 'idle'
	private qrString?: string
	private qrDataUrl?: string
	private jid?: string
	private pushName?: string
	private lastConnectedAt?: string
	private lastDisconnectReason?: string
	private lastDisconnectCode?: number
	private lastDisconnectAt?: string
	/** Consecutive reconnect attempts since the last `open` (drives the backoff). */
	private reconnectAttempts = 0

	private starting = false
	private startingSince = 0
	/** Bumped by the watchdog when it gives up on a hung `start()`, so that one bails out. */
	private startGeneration = 0
	private stopped = false
	private reconnectTimer?: NodeJS.Timeout

	// Live, in-memory only (not persisted) — cleared on restart. Matches "live, on-demand".
	private readonly contacts = new Map<string, ContactLite>()
	private readonly chats = new Map<string, ChatLite>()
	/** Recent interactive sends and clicks (newest last), for the test panel. */
	private readonly interactiveLog: InteractiveLogEntry[] = []

	// History deliveries are chained so batches reach the receiver in order and one
	// multi-thousand-message sync never floods it with parallel POSTs.
	private historyQueue: Promise<void> = Promise.resolve()
	/** Serialises synchronous history reads so each reply maps to exactly one caller. */
	private readQueue: Promise<unknown> = Promise.resolve()

	// On-demand history requests awaiting the phone's reply (correlation + origin tag).
	private readonly pending = new Map<string, PendingOnDemand>()
	private fullSync?: FullSyncStatus
	private backfill: BackfillStatus = {
		running: false,
		days: 0,
		chats: 0,
		chatsDone: 0,
		requests: 0,
		messages: 0,
		timeouts: 0
	}
	private backfillStop = false

	/** Com crivo: a lista de conversas do celular e os nomes, até irem ao app. Só na memória. */
	private readonly conversas = new Map<string, Conversa>()
	private readonly enviadas = new Map<string, string>()
	private readonly agenda = new Map<string, string>()
	private readonly perfis = new Map<string, string>()
	private esquecerLista?: NodeJS.Timeout
	private enviarDepois?: NodeJS.Timeout
	private agendaPedida = false
	/** Quando esta conexão foi pareada (só na leitura do QR; some se o hub reinicia). */
	private pareadoEm?: string
	private readonly ancoras = new Map<string, (m: RawMessage) => void>()
	private comparacao: Promise<void> = Promise.resolve()
	private andamento?: Omit<AndamentoComparacao, 'sugeridas'>

	constructor(meta: SessionMeta, paths: SessionPaths) {
		super()
		this.id = meta.id
		this.meta = meta
		this.paths = paths
	}

	getMeta(): SessionMeta {
		return { ...this.meta }
	}

	updateMeta(patch: Partial<Pick<SessionMeta, 'name' | 'webhookUrl' | 'webhookEvents'>>): SessionMeta {
		this.meta = { ...this.meta, ...patch, updatedAt: new Date().toISOString() }
		this.emit('update')
		return this.getMeta()
	}

	/** Troca o crivo (ver `crivo.ts`) e esquece da memória quem não está liberado. */
	setCrivo(crivo: SessionMeta['crivo']): void {
		this.meta = { ...this.meta, crivo, updatedAt: new Date().toISOString() }
		if (crivo) {
			for (const mapa of [this.contacts, this.chats]) {
				for (const jid of [...mapa.keys()]) {
					if (!liberada(crivo, jid)) {
						mapa.delete(jid)
					}
				}
			}

			this.interactiveLog.splice(0)
		} else {
			this.esquecer()
		}

		this.emit('update')
	}

	private esquecer(): void {
		clearTimeout(this.esquecerLista)
		clearTimeout(this.enviarDepois)
		for (const mapa of [this.conversas, this.enviadas, this.agenda, this.perfis]) {
			mapa.clear()
		}

		this.agendaPedida = false
		this.andamento = undefined
	}

	/**
	 * O aviso do pacote inicial do celular (a biblioteca não o abre em linha com crivo). Um de
	 * cada vez, e só o que veio da própria conta: ninguém de fora consegue mandar um.
	 */
	private compararPacotes(recebidos: Record<string, unknown>): void {
		const upsert = recebidos['messages.upsert'] as { messages?: WAMessage[] } | undefined
		for (const m of upsert?.messages ?? []) {
			this.captureFullSyncResponse(m as RawMessage)
			if (m.category === 'peer') {
				const p = m.message?.protocolMessage
				logger.info(
					{ session: this.id, abriu: !!m.message, tipo: p?.type, pacote: p?.historySyncNotification?.syncType },
					'crivo: aviso do próprio celular processado'
				)
			}

			const aviso = m.key?.fromMe ? m.message?.protocolMessage?.historySyncNotification : undefined
			if (aviso && PACOTES_INICIAIS.includes(Number(aviso.syncType))) {
				const a = this.andamentoAtual()
				a.pacotes++
				a.progresso = Math.max(a.progresso ?? 0, Math.min(100, Number(aviso.progress) || 0)) || undefined
				this.comparacao = this.comparacao.then(async () => {
					const ok = await this.compararPacote(aviso)
					await this.confirmarPacote(m.key)
					if (this.andamento === a) {
						a[ok ? 'abertos' : 'falhas']++
						a.ultimo = new Date().toISOString()
					}
				})
			}
		}
	}

	/**
	 * O celular só dá a sincronização por terminada com a confirmação de cada pacote no NÚMERO da
	 * conta. A biblioteca responde ao endereço de origem, que pode ser o LID: aí vai outra.
	 */
	private async confirmarPacote(key: WAMessage['key']): Promise<void> {
		const eu = this.sock?.authState.creds.me?.id
		const pelaBiblioteca = !!key.remoteJid?.endsWith('@s.whatsapp.net')
		if (!eu || !key.id) {
			return
		}

		try {
			if (!pelaBiblioteca) {
				await this.sock!.sendReceipt(jidNormalizedUser(eu), undefined, [key.id], 'hist_sync')
			}

			logger.info({ session: this.id, pelaBiblioteca }, 'crivo: pacote confirmado ao celular')
		} catch {
			logger.warn({ session: this.id }, 'crivo: a confirmação do pacote não saiu')
		}
	}

	private andamentoAtual(): Omit<AndamentoComparacao, 'sugeridas'> {
		const agora = new Date().toISOString()
		if (!this.andamento) {
			this.andamento = { inicio: agora, pacotes: 0, abertos: 0, falhas: 0 }
			clearTimeout(this.esquecerLista)
			this.esquecerLista = setTimeout(() => this.esquecer(), VALIDADE_LISTA_MS)
			this.esquecerLista.unref()
		}

		this.andamento.ultimo = agora
		return this.andamento
	}

	private async compararPacote(aviso: proto.Message.IHistorySyncNotification): Promise<boolean> {
		for (let tentativa = 1; tentativa <= 3; tentativa++) {
			try {
				const pacote = (await downloadAndProcessHistorySyncNotification(aviso, {})) as unknown as Pacote
				if (this.meta.crivo) {
					this.juntar(pacote)
					await this.enviarConversas()
				}

				return true
			} catch {
				// Sem o texto do erro: ele poderia citar uma conversa.
				logger.warn({ session: this.id, syncType: aviso.syncType, tentativa }, 'crivo: pacote inicial não aberto')
				await sleep(2_000 * tentativa)
			}
		}

		return false
	}

	private juntar(pacote: Pacote): void {
		if (pacote.syncType === PUSH_NAME) {
			nomes((pacote.contacts ?? []).map(c => ({ id: c.id, nome: c.notify }))).forEach((n, j) => this.perfis.set(j, n))
		}

		for (const c of conversasDoPacote(pacote, this.eu())) {
			const antes = this.conversas.get(c.jid)
			// Os pacotes repetem a conversa com mensagens mais velhas: vale a mais nova.
			this.conversas.set(c.jid, antes && antes.em >= c.em ? { ...c, ...antes, alt: antes.alt ?? c.alt } : { ...antes, ...c })
		}
	}

	/** Os nomes da agenda passam pelos eventos da biblioteca, em qualquer ordem com os pacotes. */
	private colherAgenda(eventos: Record<string, unknown>): void {
		const lista = [eventos['contacts.upsert'], eventos['contacts.update']].flatMap(x => (Array.isArray(x) ? x : [])) as Array<{
			id?: string
			lid?: string
			phoneNumber?: string
			name?: string
		}>
		if (!this.andamento || !lista.length) {
			return
		}

		nomes(lista.map(c => ({ ...c, nome: c.name }))).forEach((n, j) => this.agenda.set(j, n))
		clearTimeout(this.enviarDepois)
		this.enviarDepois = setTimeout(() => {
			this.comparacao = this.comparacao.then(() => this.enviarConversas())
		}, 1_000)
		this.enviarDepois.unref()
	}

	/** Pede a agenda inteira de novo (sem isso a biblioteca só traria o que mudou). */
	private async pedirAgenda(sock: WASocket): Promise<void> {
		if (this.agendaPedida || !this.andamento || !sock.authState.creds.myAppStateKeyId) {
			return
		}

		this.agendaPedida = true
		try {
			await sock.authState.keys.set({ 'app-state-sync-version': { [AGENDA]: null } })
			await sock.resyncAppState([AGENDA], true)
			logger.info({ session: this.id, nomes: this.agenda.size }, 'crivo: agenda do celular recebida')
		} catch {
			this.agendaPedida = false
			logger.warn({ session: this.id }, 'crivo: a agenda do celular não veio')
		}
	}

	private async enviarConversas(): Promise<void> {
		const marca = (c: Conversa) => `${c.em}|${c.nome ?? ''}|${c.ancora?.id ?? ''}`
		const novas = [...this.conversas.values()].map(({ salvo, ...c }) => {
			const de = (mapa: Map<string, string>) => mapa.get(c.jid) ?? (c.alt ? mapa.get(c.alt) : undefined)
			const nome = de(this.agenda) ?? (salvo ? c.nome : undefined) ?? de(this.perfis) ?? c.nome
			const ultima = c.ultima && summarizeMessage(c.ultima as WAMessage)
			return { ...c, ...(nome ? { nome } : {}), ...(ultima ? { ultima } : {}) }
		}).filter(c => this.enviadas.get(c.jid) !== marca(c))
		const { webhookUrl } = this.meta
		for (let i = 0; webhookUrl && i < novas.length; i += 50) {
			const conversas = novas.slice(i, i + 50)
			const ok = await dispatchWebhook(webhookUrl, {
				sessionId: this.id,
				event: 'crivo.sugeridas',
				timestamp: new Date().toISOString(),
				// O app puxa de novo o histórico das liberadas a cada leitura do QR.
				data: { conversas, pareamento: this.pareadoEm }
			})
			if (ok) {
				for (const c of conversas) {
					this.enviadas.set(c.jid, marca(c))
					// Entregue: a mensagem sai da memória (e um pacote mais velho não a repõe).
					this.conversas.set(c.jid, { ...this.conversas.get(c.jid)!, ultima: undefined })
				}
			}
		}

		logger.info({ session: this.id, conversas: novas.length }, 'crivo: lista do celular enviada ao app')
	}

	/** O LID de cada número liberado (e vice-versa), pelo que a sessão já conhece. */
	async completarApelidos(): Promise<void> {
		for (const jid of this.meta.crivo?.liberados ?? []) {
			const outro = (await this.chatJidCandidates(jid)).find(j => j !== jid)
			this.aprender(jid, outro)
		}
	}

	private aprender(a?: string | null, b?: string | null): boolean {
		const novo = this.meta.crivo && aprenderApelido(this.meta.crivo, a, b)
		if (!novo) {
			return false
		}

		this.meta = { ...this.meta, crivo: novo }
		this.emit('update') // o manager grava
		return true
	}

	private eu(): Array<string | undefined> {
		const me = this.sock?.authState.creds.me ?? this.sock?.user
		return [me?.id, me?.lid]
	}

	/** Linha com crivo: só fala com (e lê de) quem o dono liberou. */
	private async exigirLiberada(target: string): Promise<void> {
		const { crivo } = this.meta
		if (crivo && !liberada(crivo, ...(await this.chatJidCandidates(target)))) {
			throw new Boom('Conversa não liberada pelo dono desta linha', { statusCode: 403 })
		}
	}

	private recusarComCrivo(): void {
		if (this.meta.crivo) {
			throw new Boom('Indisponível em linha com crivo do dono', { statusCode: 403 })
		}
	}

	getInfo(): SessionInfo {
		const { crivo, ...meta } = this.meta
		return {
			...meta,
			...(crivo
				? {
						crivo: {
							ativo: true as const,
							liberados: crivo.liberados.length,
							...(this.andamento ? { comparacao: { ...this.andamento, sugeridas: this.enviadas.size } } : {})
						}
					}
				: {}),
			status: this.status,
			jid: this.jid,
			pushName: this.pushName,
			phoneNumber: this.jid ? this.jid.split('@')[0]?.split(':')[0] : undefined,
			hasQr: Boolean(this.qrString) && this.status === 'qr',
			lastConnectedAt: this.lastConnectedAt,
			lastDisconnectReason: this.lastDisconnectReason,
			lastDisconnectCode: this.lastDisconnectCode,
			lastDisconnectAt: this.lastDisconnectAt,
			reconnectAttempts: this.reconnectAttempts
		}
	}

	getQr(): { status: SessionStatus; qr?: string; qrImage?: string } {
		return { status: this.status, qr: this.qrString, qrImage: this.qrDataUrl }
	}

	isOpen(): boolean {
		return this.status === 'open'
	}

	private setStatus(status: SessionStatus) {
		if (this.status !== status) {
			this.status = status
			logger.info({ session: this.id, status }, 'session status changed')
			this.emit('update')
		}
	}

	/** Boot (or reboot) the underlying socket. Safe to call repeatedly. */
	async start(): Promise<void> {
		if (this.starting || this.status === 'open') {
			return
		}

		this.starting = true
		this.startingSince = Date.now()
		const generation = ++this.startGeneration
		this.stopped = false

		try {
			// Credenciais de uma sessão deslogada estão mortas: reabrir com elas só
			// devolve 401 (logged_out) de novo e o QR nunca nasce. Recomeça do zero
			// (só o auth/ — meta e histórico ficam).
			if (this.status === 'logged_out') {
				await this.resetAuth()
			}

			const { state, saveCreds } = await useMultiFileAuthState(this.paths.authDir)
			this.saveCreds = saveCreds

			const { version } = await resolveWaVersion()
			if (generation !== this.startGeneration || this.stopped) {
				return // superseded by the watchdog (or stopped) while we were waiting
			}

			this.setStatus('connecting')

			// Com crivo, o registro da biblioteca sai limpo: os erros dela citam números.
			const log = this.meta.crivo ? registroMudo(logger, this.id) : logger.child({ session: this.id })
			const chaves: typeof state.keys = {
				...state.keys,
				set: dados =>
					state.keys.set(this.meta.crivo ? (filtrarChaves(this.meta.crivo, dados, this.eu()) as typeof dados) : dados)
			}
			const sock = makeWASocket({
				version,
				logger: log,
				// O celular decide na hora do QR quanto histórico manda: para o "Desktop" vai mais do
				// que para um navegador. Só na linha com crivo, a que lê a lista inteira do celular.
				browser: this.meta.crivo ? Browsers.macOS('Desktop') : Browsers.ubuntu('Chrome'),
				markOnlineOnConnect: config.session.markOnlineOnConnect,
				auth: {
					creds: state.creds,
					keys: makeCacheableSignalKeyStore(chaves, log)
				},
				generateHighQualityLinkPreview: true,
				// Old conversations (with content) arrive in `messaging-history.set`. The
				// library asks for the full history but, by default, DISCARDS the FULL
				// chunks (`syncType !== FULL`) — so only a few recent days ever surfaced.
				// Process every chunk; receivers decide what to keep.
				// With the owner's screening (crivo) the library opens nothing at pairing, only the
				// on-demand history of a chat they released; `compararPacotes` looks at the initial
				// chunks in memory, just to suggest whom the company already knows.
				syncFullHistory: true,
				shouldSyncHistoryMessage: m => !this.meta.crivo || m.syncType === SYNC_ON_DEMAND,
				// Status (stories) is never used by the lines, and acking Status media was
				// the cause of the stream errors that dropped the connection about every
				// 50 minutes (12/2026). Ignore it at the source.
				shouldIgnoreJid: jid =>
					isJidStatusBroadcast(jid) || (!!this.meta.crivo && deveIgnorar(this.meta.crivo, jid, this.eu()))
			})

			this.encerrar()
			this.sock = sock
			this.bindEvents(sock)
		} catch (error) {
			logger.error({ session: this.id, err: (error as Error).message }, 'failed to start session')
			this.setStatus('close')
			this.scheduleReconnect()
		} finally {
			if (generation === this.startGeneration) {
				this.starting = false
			}
		}
	}

	private bindEvents(sock: WASocket) {
		// Só o envelope (nome, número, hora): a mensagem em si é descartada sem abrir.
		// `prepend`: o apelido precisa ser aprendido antes de a biblioteca decidir descartar.
		sock.ws.prependListener('CB:message', (node: { attrs: Record<string, string | undefined> }) => {
			if (!this.meta.crivo || this.sock !== sock) {
				return
			}

			if (node.attrs.category === 'peer') {
				logger.info({ session: this.id }, 'crivo: chegou aviso do próprio celular')
			}

			const { jid, alt } = enderecos(node.attrs, this.eu())
			this.aprender(jid, alt)
			const nova = conversaNova(this.meta.crivo, node.attrs, this.eu())
			if (nova) {
				void this.avisarNova(nova)
			}
		})

		sock.ev.process(async recebidos => {
			// Conexão trocada por outra: o fim dela (ou um QR atrasado) não diz nada da atual.
			if (this.sock !== sock) {
				return
			}

			this.entregarAncora(recebidos)
			if (this.meta.crivo) {
				this.compararPacotes(recebidos)
				this.colherAgenda(recebidos)
				void this.pedirAgenda(sock)
			}

			const events = (this.meta.crivo ? filtrarEventos(this.meta.crivo, recebidos) : recebidos) as typeof recebidos
			if (events['creds.update']) {
				await this.saveCreds?.()
				this.forward('creds.update', {})
			}

			const update = events['connection.update']
			if (update) {
				await this.onConnectionUpdate(update)
			}

			this.capture(events)

			for (const key of Object.keys(events) as (keyof typeof events)[]) {
				if (key === 'creds.update' || key === 'connection.update') {
					continue
				}

				if (key === 'messaging-history.set') {
					const data = events[key] as HistorySetData
					this.forwardHistory(data, this.settlePending(data))
					continue
				}

				this.forward(key as WebhookEvent, events[key])
			}
		})
	}

	/** Extract metadata-only history + maintain live contact/chat maps from events. */
	private capture(events: Record<string, unknown>) {
		try {
			const upserts = events['messages.upsert'] as { messages?: RawMessage[] } | undefined
			if (upserts?.messages) {
				for (const m of upserts.messages) {
					this.captureInteractiveReply(m)
					this.captureFullSyncResponse(m)
					const entry = this.toHistoryEntry(m)
					if (entry) {
						void appendHistory(this.id, entry)
					}
				}
			}

			this.captureInteractiveStatus(events)

			const contacts = [
				...((events['contacts.upsert'] as unknown[]) ?? []),
				...((events['contacts.update'] as unknown[]) ?? [])
			] as Array<{ id?: string; name?: string; notify?: string }>
			for (const c of contacts) {
				if (c.id) {
					const prev = this.contacts.get(c.id) ?? { id: c.id }
					this.contacts.set(c.id, { id: c.id, name: c.name ?? prev.name, notify: c.notify ?? prev.notify })
				}
			}

			const chats = [
				...((events['chats.upsert'] as unknown[]) ?? []),
				...((events['chats.update'] as unknown[]) ?? [])
			] as Array<{ id?: string; name?: string; unreadCount?: number; conversationTimestamp?: number }>
			for (const c of chats) {
				if (c.id) {
					const prev = this.chats.get(c.id) ?? { id: c.id }
					this.chats.set(c.id, {
						id: c.id,
						name: c.name ?? prev.name,
						unread: c.unreadCount ?? prev.unread,
						ts: c.conversationTimestamp ?? prev.ts
					})
				}
			}

			const histSet = events['messaging-history.set'] as HistorySetData | undefined
			if (histSet) {
				// Record metadata for history messages too: it is the anchor store for
				// on-demand fetches (WhatsApp needs a message the device already has).
				const entries: HistoryEntry[] = []
				for (const m of histSet.messages ?? []) {
					const entry = this.toHistoryEntry(m)
					if (entry) {
						entries.push(entry)
					}
				}

				void appendHistoryBatch(this.id, entries)

				for (const c of histSet.contacts ?? []) {
					if (c.id) {
						this.contacts.set(c.id, { id: c.id, name: c.name, notify: c.notify })
					}
				}
				for (const c of histSet.chats ?? []) {
					if (c.id) {
						const prev = this.chats.get(c.id) ?? { id: c.id }
						this.chats.set(c.id, { id: c.id, name: c.name ?? prev.name, ts: c.conversationTimestamp ?? prev.ts })
					}
				}
			}
		} catch (error) {
			logger.warn({ session: this.id, err: (error as Error).message }, 'event capture failed')
		}
	}

	/**
	 * A click on one of our buttons/lists: normalised into `interactiveReply` ON the
	 * message itself, so the webhook receiver reads one shape instead of four.
	 */
	private captureInteractiveReply(m: RawMessage) {
		const key = m.key
		if (!key || key.fromMe || !m.message) {
			return
		}

		const reply = extractInteractiveReply(m)
		if (!reply) {
			return
		}

		;(m as RawMessage & { interactiveReply?: InteractiveReply }).interactiveReply = reply
		this.logInteractive({
			at: new Date().toISOString(),
			dir: 'in',
			chat: key.remoteJid ?? '',
			id: key.id,
			reply,
			from: key.participant ?? key.remoteJid
		})
	}

	/** Receipts of OUR interactive sends (1:1 status updates and group receipts). */
	private captureInteractiveStatus(events: Record<string, unknown>) {
		const updates = (events['messages.update'] as Array<{
			key?: { id?: string }
			update?: { status?: number; messageStubParameters?: unknown[] }
		}>) ?? []
		for (const u of updates) {
			const status = u.update?.status
			if (u.key?.id && typeof status === 'number') {
				this.markInteractive(u.key.id, STATUS_NAMES[status] ?? String(status), u.update?.messageStubParameters)
			}
		}

		const receipts = (events['message-receipt.update'] as Array<{
			key?: { id?: string }
			receipt?: { readTimestamp?: unknown; receiptTimestamp?: unknown }
		}>) ?? []
		for (const r of receipts) {
			if (r.key?.id) {
				this.markInteractive(r.key.id, r.receipt?.readTimestamp ? 'read' : 'delivered')
			}
		}
	}

	private markInteractive(id: string, status: string, stub?: unknown[]) {
		const entry = this.interactiveLog.find(e => e.dir === 'out' && e.id === id)
		if (!entry) {
			return
		}

		// receipts arrive out of order: never step back (read → delivered)
		if ((STATUS_RANK[status] ?? 0) < (STATUS_RANK[entry.status ?? ''] ?? 0)) {
			return
		}

		entry.status = status
		entry.statusAt = new Date().toISOString()
		if (status === 'error') {
			entry.error = stub?.length ? stub.map(String).join(' ') : 'error'
		}
	}

	private logInteractive(entry: InteractiveLogEntry) {
		this.interactiveLog.push(entry)
		if (this.interactiveLog.length > INTERACTIVE_LOG_SIZE) {
			this.interactiveLog.splice(0, this.interactiveLog.length - INTERACTIVE_LOG_SIZE)
		}
	}

	getInteractiveLog(): InteractiveLogEntry[] {
		return [...this.interactiveLog].reverse()
	}

	/**
	 * Send reply buttons, a list or call-to-action buttons (see `interactive.ts`).
	 * Goes straight to `relayMessage` with the recipe's `biz` node: `sendMessage`
	 * has no content type for these. The caller learns about delivery from the
	 * receipts (`messages.update` / `message-receipt.update`) — a send that returns
	 * here can still be dropped silently by WhatsApp.
	 */
	async sendInteractive(jid: string, spec: InteractiveSpec, recipeName?: unknown) {
		await this.exigirLiberada(jid)
		const sock = this.requireSock()
		const { name, recipe } = resolveRecipe(spec, recipeName)
		const { message, additionalNodes } = buildInteractive(spec, recipe, !!isJidGroup(jid))
		const full = generateWAMessageFromContent(jid, message, {
			userJid: sock.user!.id,
			messageId: generateMessageIDV2(sock.user?.id)
		})
		const entry: InteractiveLogEntry = {
			at: new Date().toISOString(),
			dir: 'out',
			chat: jid,
			id: full.key.id ?? undefined,
			kind: spec.kind,
			recipe: name,
			status: 'sending'
		}
		this.logInteractive(entry)
		try {
			await sock.relayMessage(jid, full.message!, { messageId: full.key.id!, additionalNodes })
		} catch (error) {
			entry.status = 'error'
			entry.error = (error as Error).message
			throw error
		}

		if (entry.status === 'sending') {
			entry.status = 'sent'
		}

		// Same as `sendMessage` with `emitOwnEvents`: our own message also comes out
		// as a `messages.upsert` (webhooks and the activity history see it).
		process.nextTick(() => {
			sock.upsertMessage(full, 'append').catch(err =>
				logger.warn({ session: this.id, err: (err as Error).message }, 'own interactive upsert failed')
			)
		})

		return { key: full.key, recipe: name }
	}

	/** Metadata record for one message (no content); also bumps the live chat map. */
	private toHistoryEntry(m: RawMessage): HistoryEntry | undefined {
		const chat = m.key?.remoteJid
		if (!chat) {
			return undefined
		}

		const ts = tsSeconds(m.messageTimestamp) ?? Math.floor(Date.now() / 1000)
		const live = this.chats.get(chat) ?? { id: chat }
		if (!live.ts || ts > live.ts) {
			live.ts = ts
		}

		this.chats.set(chat, live)
		return {
			t: ts * 1000,
			dir: m.key?.fromMe ? 'out' : 'in',
			chat,
			type: m.message ? (getContentType(m.message as never) ?? 'unknown') : 'unknown',
			id: m.key?.id,
			status: typeof m.status === 'number' ? String(m.status) : undefined
		}
	}

	getContacts(): ContactLite[] {
		return [...this.contacts.values()].sort((a, b) => (a.name ?? a.notify ?? a.id).localeCompare(b.name ?? b.notify ?? b.id))
	}

	getChats(): ChatLite[] {
		return [...this.chats.values()].sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0))
	}

	async getHistory(limit = 100) {
		return queryHistory(this.id, limit)
	}

	async getStats(timeZone?: string) {
		return historyStats(this.id, Date.now(), timeZone)
	}

	private async onConnectionUpdate(update: Partial<ConnectionState>) {
		const { connection, lastDisconnect, qr } = update

		if (qr) {
			this.qrString = qr
			try {
				this.qrDataUrl = await QRCode.toDataURL(qr, { margin: 1, scale: 6 })
			} catch {
				this.qrDataUrl = undefined
			}

			// A QR on screen is not a failure: the next drop starts the back-off from scratch.
			this.reconnectAttempts = 0
			this.setStatus('qr')
		}

		// O QR acabou de ser lido: a tela de progresso já pode começar.
		if (update.isNewLogin && this.meta.crivo) {
			this.esquecer()
			this.pareadoEm = new Date().toISOString()
			this.andamentoAtual()
		}

		if (connection === 'connecting') {
			this.setStatus('connecting')
		}

		if (connection === 'open') {
			this.qrString = undefined
			this.qrDataUrl = undefined
			this.jid = this.sock?.user?.id ? jidNormalizedUser(this.sock.user.id) : undefined
			this.pushName = this.sock?.user?.name
			this.lastConnectedAt = new Date().toISOString()
			this.lastDisconnectReason = undefined
			this.lastDisconnectCode = undefined
			this.reconnectAttempts = 0
			this.setStatus('open')
		}

		if (connection === 'close') {
			const statusCode = (lastDisconnect?.error as Boom | undefined)?.output?.statusCode
			this.lastDisconnectReason = lastDisconnect?.error?.message ?? String(statusCode ?? 'unknown')
			this.lastDisconnectCode = statusCode
			this.lastDisconnectAt = new Date().toISOString()

			if (statusCode === DisconnectReason.loggedOut) {
				this.sock = undefined
				this.esquecer()
				await this.resetAuth()
				this.setStatus('logged_out')
				logger.warn({ session: this.id }, 'session logged out from phone; credentials cleared, next start shows a QR')
			} else {
				this.setStatus('close')
				if (statusCode === DisconnectReason.connectionReplaced || statusCode === DisconnectReason.forbidden) {
					logger.warn({ session: this.id, statusCode }, 'session closed by WhatsApp; backing off before reconnecting')
				}

				this.scheduleReconnect(statusCode)
			}
		}

		this.forward('connection.update', {
			connection,
			statusCode: (lastDisconnect?.error as Boom | undefined)?.output?.statusCode,
			reason: this.lastDisconnectReason,
			status: this.status
		})
	}

	/**
	 * Safety net, called every minute by the manager: a session that dropped must always
	 * have a reconnect attempt in flight. If an `await` inside `start()` never settles the
	 * `starting` flag stays up forever and every later reconnect returns early — the
	 * session sits in `close` until someone restarts the server (incident 2026-12-15).
	 * Never touches a session that is open, waiting for a QR, logged out or stopped.
	 */
	watchdog() {
		if (this.stopped || this.status !== 'close' || this.reconnectTimer) {
			return
		}

		if (this.starting) {
			if (Date.now() - this.startingSince < START_HUNG_MS) {
				return
			}

			logger.warn({ session: this.id, sinceMs: Date.now() - this.startingSince }, 'start() hung; retrying')
			this.startGeneration++
			this.starting = false
		} else {
			logger.warn({ session: this.id }, 'session closed with no reconnect scheduled; retrying')
		}

		this.scheduleReconnect()
	}

	private scheduleReconnect(statusCode?: number) {
		if (this.stopped || this.reconnectTimer) {
			return
		}

		// O atalho do 515 vale só na hora dele: se o `start()` falhou depois, espera crescente.
		const anterior = this.lastDisconnectCode === DisconnectReason.restartRequired ? undefined : this.lastDisconnectCode
		const delay = reconnectDelay(this.reconnectAttempts, statusCode ?? anterior)
		this.reconnectAttempts++
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = undefined
			void this.start()
		}, delay)
	}

	/** Completa o número (quando só veio o LID) e avisa o app. Nunca vai à fila em disco. */
	private async avisarNova(nova: NonNullable<ReturnType<typeof conversaNova>>) {
		if (!nova.alt) {
			const outro = (await this.chatJidCandidates(nova.jid)).find(j => j !== nova.jid)
			if (outro) {
				nova = { ...nova, alt: outro }
			}

			// Já estava liberada e só agora se soube deste endereço: esta mensagem foi
			// descartada, o app busca pelo histórico.
			if (this.aprender(nova.jid, outro)) {
				this.forward('crivo.lacuna', nova)
				return
			}
		}

		this.forward('crivo.nova', nova)
	}

	private forward(event: WebhookEvent, data: unknown) {
		const { webhookUrl, webhookEvents } = this.meta
		if (!webhookUrl || (!event.startsWith('crivo.') && !webhookEvents.includes(event))) {
			return
		}

		void dispatchWebhook(webhookUrl, {
			sessionId: this.id,
			event,
			timestamp: new Date().toISOString(),
			data
		})
	}

	/**
	 * Forward `messaging-history.set` in batches of `webhook.historyBatchSize` messages.
	 * The first batch also carries `chats`/`contacts`; every batch carries the sync
	 * metadata plus `part`/`parts` so receivers can tell the pieces apart. Deliveries
	 * are chained (sequential) across syncs.
	 */
	private forwardHistory(data: HistorySetData, origin?: HistoryOrigin) {
		const { webhookUrl, webhookEvents } = this.meta
		if (!webhookUrl || !webhookEvents.includes('messaging-history.set') || !data) {
			return
		}

		const messages = data.messages ?? []
		const size = config.webhook.historyBatchSize
		const parts = Math.max(1, Math.ceil(messages.length / size))
		const base = {
			syncType: data.syncType,
			progress: data.progress,
			isLatest: data.isLatest,
			chunkOrder: data.chunkOrder,
			peerDataRequestSessionId: data.peerDataRequestSessionId,
			// on-demand replies only: 'card' (one chat, asked explicitly) or 'backfill'
			...(origin ? { origin } : {})
		}
		logger.info(
			{ session: this.id, syncType: data.syncType, messages: messages.length, parts, origin },
			'forwarding history sync'
		)

		for (let i = 0; i < parts; i++) {
			const batch = {
				...base,
				messages: messages.slice(i * size, (i + 1) * size),
				chats: i === 0 ? (data.chats ?? []) : [],
				contacts: i === 0 ? (data.contacts ?? []) : [],
				part: i + 1,
				parts
			}
			this.historyQueue = this.historyQueue.then(async () => {
				await dispatchWebhook(webhookUrl, {
					sessionId: this.id,
					event: 'messaging-history.set',
					timestamp: new Date().toISOString(),
					data: batch
				})
			})
		}
	}

	/**
	 * Ask the phone for OLDER messages of one chat (on-demand history sync). The reply
	 * is asynchronous: it arrives as a `messaging-history.set` event (syncType
	 * ON_DEMAND = 6) and is forwarded to the webhook like any other history.
	 *
	 * `target` is a JID or a phone number. The anchor must be a message the device
	 * already has — the caller's, or else the oldest one this server has seen for the
	 * chat (pn and lid forms are both tried).
	 */
	async fetchHistory(
		target: string,
		count = MAX_ON_DEMAND,
		anchor?: HistoryAnchor,
		origin: HistoryOrigin = 'card'
	): Promise<{ requestId: string; jid: string; anchor: HistoryAnchor }> {
		this.requireSock()
		await this.exigirLiberada(target)
		if (anchor?.remoteJid) {
			await this.exigirLiberada(anchor.remoteJid)
		}

		const n = Math.min(Math.max(Math.floor(count) || MAX_ON_DEMAND, 1), MAX_ON_DEMAND)

		let chosen: HistoryAnchor | undefined = anchor
		if (!chosen) {
			const candidates = await this.chatJidCandidates(target)
			const oldest = await oldestForChat(this.id, candidates)
			if (oldest?.id) {
				chosen = {
					id: oldest.id,
					fromMe: oldest.dir === 'out',
					timestamp: Math.floor(oldest.t / 1000),
					remoteJid: oldest.chat
				}
			}
		}

		if (!chosen?.id || !chosen.timestamp) {
			throw new Boom(
				'No known message in this chat to anchor the history request. Send or receive one message ' +
					'in the chat, or pass `anchor` ({ id, fromMe, timestamp }) from a message you have stored.',
				{ statusCode: 422 }
			)
		}

		const jid = chosen.remoteJid || (await this.chatJidCandidates(target))[0]!
		const token = this.registerPending(origin, await this.chatJidCandidates(jid))
		let requestId: string
		try {
			requestId = await this.pedirHistorico(n, { ...chosen, remoteJid: jid })
		} catch (error) {
			this.pending.delete(token)
			throw error
		}

		const entry = this.pending.get(token)
		if (entry) {
			entry.requestId = requestId
		}
		logger.info({ session: this.id, jid, count: n, requestId }, 'on-demand history requested')
		return { requestId, jid, anchor: { ...chosen, remoteJid: jid } }
	}

	// ---------------------------------------------------------------------------
	// History without re-pairing
	//
	// WhatsApp only pushes the full history when a device is LINKED. An already-
	// linked device (this one) can still pull it two ways, both answered by the
	// phone as `messaging-history.set` and forwarded like any other history:
	//   1. FULL_HISTORY_SYNC_ON_DEMAND — one request for the whole history
	//      (`requestFullHistory`). The phone may refuse (its answer is captured).
	//   2. HISTORY_SYNC_ON_DEMAND per chat — "load older messages", 50 at a time,
	//      anchored on the oldest message we know (`startBackfill`). This is what
	//      WhatsApp Web does when you scroll up.
	// ---------------------------------------------------------------------------

	/** Track an on-demand request so its reply can be tagged (and awaited). */
	private registerPending(origin: HistoryOrigin, jids: string[], resolve?: PendingOnDemand['resolve']): string {
		const now = Date.now()
		for (const [key, p] of this.pending) {
			if (now - p.at > (p.origin === 'arquivo' ? ATRASO_ARQUIVO_MS : 5 * 60_000)) {
				this.pending.delete(key)
			}
		}

		const token = randomUUID()
		this.pending.set(token, { origin, jids: new Set(jids), at: now, resolve })
		if (!resolve) {
			// Nobody awaits a 'card' reply: drop it if the phone never answers, so a
			// stale entry can't be matched to a later notification of the same chat.
			setTimeout(() => this.pending.delete(token), 5 * 60_000).unref?.()
		}

		return token
	}

	/**
	 * Match an on-demand history reply to its request — by request id when the phone
	 * echoes it, else by chat. Resolves a waiting backfill and returns the origin.
	 */
	private settlePending(data: HistorySetData): HistoryOrigin | undefined {
		if (!data || data.syncType !== SYNC_ON_DEMAND) {
			return undefined
		}

		const chats = new Set<string>()
		for (const m of data.messages ?? []) {
			if (m.key?.remoteJid) {
				chats.add(jidNormalizedUser(m.key.remoteJid))
			}
		}

		let match: [string, PendingOnDemand] | undefined
		for (const entry of this.pending) {
			if (data.peerDataRequestSessionId && entry[1].requestId === data.peerDataRequestSessionId) {
				match = entry
				break
			}
		}

		if (!match) {
			for (const entry of this.pending) {
				if ([...entry[1].jids].some(j => chats.has(j))) {
					match = entry
					break
				}
			}
		}

		// An EMPTY reply (start of the chat) carries no messages to match by chat. When the
		// phone does not echo the request id either, hand it to the single request that is
		// actively waiting, instead of letting that caller stall until its timeout.
		if (!match && chats.size === 0 && !data.peerDataRequestSessionId) {
			const waiting = [...this.pending].filter(([, p]) => p.resolve)
			if (waiting.length === 1) {
				match = waiting[0]
			}
		}

		if (!match) {
			return undefined
		}

		this.pending.delete(match[0])
		match[1].resolve?.(data.messages ?? [])
		return match[1].origin
	}

	/** The phone's answer to FULL_HISTORY_SYNC_ON_DEMAND arrives as a protocol message. */
	private captureFullSyncResponse(m: RawMessage) {
		type FullResp = { requestMetadata?: { requestId?: string | null } | null; responseCode?: number | null }
		const pdo = (
			m.message as
				| {
						protocolMessage?: {
							peerDataOperationRequestResponseMessage?: {
								peerDataOperationResult?: Array<{ fullHistorySyncOnDemandRequestResponse?: FullResp | null }>
							}
						}
				  }
				| undefined
		)?.protocolMessage?.peerDataOperationRequestResponseMessage
		for (const result of pdo?.peerDataOperationResult ?? []) {
			const resp = result?.fullHistorySyncOnDemandRequestResponse
			if (!resp) {
				continue
			}

			const codes = proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult
				.FullHistorySyncOnDemandResponseCode as unknown as Record<number, string>
			const code = resp.responseCode ?? 0
			const name = codes[code] ?? String(code)
			const reqId = resp.requestMetadata?.requestId
			if (this.fullSync && (!reqId || reqId === this.fullSync.requestId)) {
				this.fullSync.response = name
				this.fullSync.respondedAt = new Date().toISOString()
			}

			logger.info({ session: this.id, response: name }, 'full history sync: phone answered')
		}
	}

	/**
	 * As conversas mais recentes com as últimas mensagens, sem ler o QR de novo. Só em linha com
	 * crivo: a resposta é aberta na memória e sai em `crivo.sugeridas` (ver `compararPacotes`).
	 */
	async pedirRecentes(conversas: number, mensagens: number): Promise<{ requestId: string }> {
		const sock = this.requireSock()
		if (!this.meta.crivo) {
			throw new Boom('Só para linha com crivo', { statusCode: 409 })
		}

		this.andamentoAtual()
		const requestId = await sock.fetchRecentConversations(conversas, mensagens)
		logger.info({ session: this.id, conversas, mensagens }, 'crivo: conversas recentes pedidas ao celular')
		return { requestId }
	}

	/** Ask the phone for the WHOLE history, without re-pairing (see block comment). */
	async requestFullHistory(days?: number): Promise<FullSyncStatus> {
		const sock = this.requireSock()
		if (this.meta.crivo) {
			// Os pacotes são abertos só na memória (ver `compararPacotes`): sai a lista, sem texto.
			this.esquecer()
			this.andamentoAtual()
			void this.pedirAgenda(sock)
		}

		const limit = days && days > 0 ? Math.floor(days) : undefined
		const requestId = randomUUID()
		await sock.sendPeerDataOperationMessage({
			peerDataOperationRequestType: proto.Message.PeerDataOperationRequestType.FULL_HISTORY_SYNC_ON_DEMAND,
			fullHistorySyncOnDemandRequest: {
				requestMetadata: { requestId },
				historySyncConfig: {
					fullSyncDaysLimit: limit,
					storageQuotaMb: 10240,
					inlineInitialPayloadInE2EeMsg: true,
					supportBizHostedMsg: true,
					supportRecentSyncChunkMessageCountTuning: true,
					supportMessageAssociation: true,
					onDemandReady: true,
					completeOnDemandReady: true
				}
			}
		})
		this.fullSync = { requestId, requestedAt: new Date().toISOString(), days: limit }
		logger.info({ session: this.id, requestId, days: limit }, 'full history sync requested')
		return { ...this.fullSync }
	}

	/**
	 * Pull older messages chat by chat, paging backwards from the oldest known
	 * message of each chat until the window (`days`), the per-chat page cap, or the
	 * start of the conversation. Runs in the background; progress via
	 * `getHistorySyncStatus`. Anchors come from this server's metadata store plus
	 * any the caller supplies (e.g. from its own database).
	 */
	async startBackfill(opts: {
		days?: number
		anchors?: HistoryAnchor[]
		maxPagesPerChat?: number
		intervalMs?: number
	}): Promise<BackfillStatus> {
		this.recusarComCrivo()
		this.requireSock()
		if (this.backfill.running) {
			throw new Boom('A history backfill is already running for this session', { statusCode: 409 })
		}

		// Reserve the slot BEFORE any await: two concurrent calls must not both pass
		// the guard while the anchor scan is running.
		const previous = this.backfill
		this.backfill = { ...previous, running: true }
		try {
			return await this.prepareBackfill(opts)
		} catch (error) {
			this.backfill = { ...previous, running: false }
			throw error
		}
	}

	private async prepareBackfill(opts: {
		days?: number
		anchors?: HistoryAnchor[]
		maxPagesPerChat?: number
		intervalMs?: number
	}): Promise<BackfillStatus> {
		const finite = (v: number | undefined) => v === undefined || Number.isFinite(v)
		if (!finite(opts.days) || !finite(opts.maxPagesPerChat) || !finite(opts.intervalMs)) {
			throw new Boom('`days`, `maxPagesPerChat` and `intervalMs` must be finite numbers', { statusCode: 400 })
		}

		const days = opts.days === undefined ? config.backfill.days : Math.max(0, Math.floor(opts.days))
		const cutoff = days ? Math.floor(Date.now() / 1000) - days * 86400 : 0

		// One oldest anchor per LOGICAL chat: the same conversation may be stored under
		// its pn and its lid; both forms map to one key (the pn when known), so it is
		// paginated once. The anchor keeps the jid its message was stored under.
		const byChat = new Map<string, HistoryAnchor>()
		const consider = async (a: HistoryAnchor) => {
			if (!a.remoteJid || !a.id || !a.timestamp) {
				return
			}

			const jid = jidNormalizedUser(a.remoteJid)
			if (!jid || IGNORED_CHAT(jid)) {
				return
			}

			const forms = await this.chatJidCandidates(jid)
			const key = forms.find(f => isPnUser(f)) ?? forms[0]!
			const prev = byChat.get(key)
			if (!prev || a.timestamp < prev.timestamp) {
				byChat.set(key, { ...a, remoteJid: jid })
			}
		}

		for (const [chat, e] of await oldestPerChat(this.id)) {
			await consider({ id: e.id!, fromMe: e.dir === 'out', timestamp: Math.floor(e.t / 1000), remoteJid: chat })
		}

		for (const a of opts.anchors ?? []) {
			await consider(a)
		}

		// Chats whose oldest known message is already past the window need nothing.
		const work = [...byChat.values()].filter(a => !cutoff || a.timestamp > cutoff)
		work.sort((a, b) => b.timestamp - a.timestamp) // most recent conversations first

		this.backfillStop = false
		this.backfill = {
			running: true,
			startedAt: new Date().toISOString(),
			days,
			chats: work.length,
			chatsDone: 0,
			requests: 0,
			messages: 0,
			timeouts: 0
		}
		logger.info({ session: this.id, chats: work.length, days }, 'history backfill started')
		void this.runBackfill(work, {
			cutoff,
			maxPages: Math.max(1, Math.floor(opts.maxPagesPerChat ?? config.backfill.maxPagesPerChat)),
			intervalMs: Math.max(250, Math.floor(opts.intervalMs ?? config.backfill.intervalMs))
		})
		return this.getBackfillStatus()
	}

	private async runBackfill(
		work: HistoryAnchor[],
		{ cutoff, maxPages, intervalMs }: { cutoff: number; maxPages: number; intervalMs: number }
	) {
		let reason = 'done'
		try {
			for (const first of work) {
				if (this.backfillStop) {
					reason = 'stopped'
					break
				}

				if (!this.isOpen()) {
					reason = 'session disconnected'
					break
				}

				this.backfill.current = first.remoteJid
				let anchor = first
				for (let page = 0; page < maxPages && !this.backfillStop && this.isOpen(); page++) {
					const messages = await this.onDemandAndWait(anchor)
					this.backfill.requests++
					if (!messages) {
						this.backfill.timeouts++
						break
					}

					this.backfill.messages += messages.length
					let oldest: HistoryAnchor | undefined
					for (const m of messages) {
						const ts = tsSeconds(m.messageTimestamp)
						if (m.key?.id && ts && (!oldest || ts < oldest.timestamp)) {
							oldest = { id: m.key.id, fromMe: Boolean(m.key.fromMe), timestamp: ts, remoteJid: anchor.remoteJid }
						}
					}

					// start of the conversation, or no progress → next chat
					if (!oldest || oldest.timestamp >= anchor.timestamp || messages.length < MAX_ON_DEMAND) {
						break
					}

					anchor = oldest
					if (cutoff && oldest.timestamp < cutoff) {
						break // past the window
					}

					await sleep(intervalMs)
				}

				this.backfill.chatsDone++
				await sleep(intervalMs)
			}

			if (this.backfillStop) {
				reason = 'stopped'
			}
		} catch (error) {
			reason = `error: ${(error as Error).message}`
			logger.warn({ session: this.id, err: (error as Error).message }, 'history backfill failed')
		} finally {
			this.backfill.running = false
			this.backfill.current = undefined
			this.backfill.finishedAt = new Date().toISOString()
			this.backfill.stoppedReason = reason
			logger.info({ session: this.id, ...this.backfill }, 'history backfill finished')
		}
	}

	/**
	 * O WhatsApp apaga o arquivo do servidor dele depois de umas semanas; o celular ainda o tem.
	 * Pede que o celular o envie de novo e devolve o endereço novo, ou o motivo de não ter vindo.
	 */
	async reenviarMidia(
		target: string,
		m: { id: string; fromMe: boolean; mediaKey: string }
	): Promise<{ directPath?: string; falha?: string }> {
		await this.exigirLiberada(target)
		const sock = this.requireSock()
		const enderecos = await this.chatJidCandidates(target)
		let falha = 'sem_resposta'
		for (const jid of enderecos.sort((a, b) => Number(isPnUser(b)) - Number(isPnUser(a)))) {
			const r = await this.pedirReenvio(sock, { remoteJid: jid, id: m.id, fromMe: m.fromMe }, m.mediaKey)
			if (r.directPath || r.falha === 'sem_resposta') {
				return r
			}

			falha = r.falha ?? falha
		}

		return { falha }
	}

	private async pedirReenvio(
		sock: WASocket,
		key: WAMessageKey,
		mediaKey: string
	): Promise<{ directPath?: string; falha?: string }> {
		let fim!: (r: { directPath?: string; falha?: string }) => void
		const resposta = new Promise<{ directPath?: string; falha?: string }>(r => (fim = r))
		const ouvir = (avisos: BaileysEventMap['messages.media-update']) => {
			const a = avisos.find(x => x.key.id === key.id)
			if (!a) {
				return
			}

			if (!a.media) {
				fim({ falha: `erro_${(a.error as Boom | undefined)?.output?.statusCode ?? 0}` })
				return
			}

			try {
				const d = decryptMediaRetryData(a.media, mediaKey, key.id!)
				fim(d.directPath ? { directPath: d.directPath } : { falha: proto.MediaRetryNotification.ResultType[d.result ?? 0] })
			} catch {
				fim({ falha: 'ilegivel' })
			}
		}

		sock.ev.on('messages.media-update', ouvir)
		const prazo = setTimeout(() => fim({ falha: 'sem_resposta' }), REENVIO_MS)
		try {
			await sock.sendNode(encryptMediaRetryRequest(key, mediaKey, sock.authState.creds.me!.id))
			const r = await resposta
			logger.info({ session: this.id, veio: Boolean(r.directPath), falha: r.falha }, 'mídia: reenvio pedido ao celular')
			return r
		} finally {
			clearTimeout(prazo)
			sock.ev.off('messages.media-update', ouvir)
		}
	}

	/** One on-demand request, resolved with the phone's reply (or undefined on timeout). */
	/**
	 * O celular ignora o pedido de conversa individual endereçado pelo LID e responde ao do
	 * número (medido em 31/12/2026; mesmo relato em mautrix/whatsapp#969).
	 */
	private async pedirHistorico(count: number, a: HistoryAnchor): Promise<string> {
		const enderecos = await this.chatJidCandidates(a.remoteJid!)
		return this.requireSock().fetchMessageHistory(
			count,
			{ remoteJid: enderecos.find(j => isPnUser(j)) ?? a.remoteJid!, fromMe: a.fromMe, id: a.id },
			// the protocol field is oldestMsgTimestampMs — anchors are kept in seconds
			a.timestamp * 1000
		)
	}

	private async onDemandAndWait(
		anchor: HistoryAnchor,
		opts: { count?: number; origin?: HistoryOrigin; timeoutMs?: number } = {}
	): Promise<RawMessage[] | undefined> {
		this.requireSock()
		const jid = anchor.remoteJid!
		let settle!: (messages: RawMessage[] | undefined) => void
		const reply = new Promise<RawMessage[] | undefined>(r => (settle = r))
		const token = this.registerPending(opts.origin ?? 'backfill', await this.chatJidCandidates(jid), msgs =>
			settle(msgs)
		)
		const timer = setTimeout(() => {
			const p = this.pending.get(token)
			if (p?.origin === 'arquivo') {
				p.resolve = undefined
			} else {
				this.pending.delete(token)
			}

			settle(undefined)
		}, opts.timeoutMs ?? config.backfill.timeoutMs)
		try {
			const requestId = await this.pedirHistorico(opts.count ?? MAX_ON_DEMAND, anchor)
			const entry = this.pending.get(token)
			if (entry) {
				entry.requestId = requestId
			}
		} catch (error) {
			clearTimeout(timer)
			this.pending.delete(token)
			throw error
		}

		const messages = await reply
		clearTimeout(timer)
		return messages
	}

	/**
	 * Read one chat's history SYNCHRONOUSLY: ask the phone for messages older than an
	 * anchor and return them in the response (they are also forwarded to the webhook,
	 * tagged origin 'card'). `full` keeps paging back — up to `maxPages`, the `days`
	 * window, the start of the chat or the time budget — and hands back `nextCursor`
	 * so the caller can continue. Content is passed through, never stored.
	 */
	readChatHistory(target: string, opts: ReadHistoryOptions = {}): Promise<ReadHistoryResult> {
		const run = this.readQueue.then(() => this.runReadHistory(target, opts))
		this.readQueue = run.catch(() => undefined)
		return run
	}

	/** O celular só devolve o que é mais velho que a âncora: ela mesma é pedida pela chave. */
	private async pedirAncora(a: HistoryAnchor): Promise<RawMessage | undefined> {
		const chegou = new Promise<RawMessage | undefined>(resolve => {
			this.ancoras.set(a.id, resolve)
			setTimeout(() => resolve(undefined), ESPERA_ANCORA_MS)
		})
		try {
			await this.requireSock().requestPlaceholderResend({ remoteJid: a.remoteJid, fromMe: a.fromMe, id: a.id })
			const m = await chegou
			logger.info({ session: this.id, veio: !!m }, 'mensagem de referência do histórico pedida')
			return m
		} catch {
			return undefined
		} finally {
			this.ancoras.delete(a.id)
		}
	}

	/** Tira dos eventos a mensagem pedida por `pedirAncora`: ela volta na leitura, não ao vivo. */
	private entregarAncora(eventos: Record<string, unknown>): void {
		const upsert = eventos['messages.upsert'] as { messages: RawMessage[] } | undefined
		if (!this.ancoras.size || !upsert) {
			return
		}

		const pedidas = upsert.messages.filter(m => m.key?.id && this.ancoras.has(m.key.id))
		if (pedidas.length) {
			upsert.messages = upsert.messages.filter(m => !pedidas.includes(m))
			pedidas.forEach(m => this.ancoras.get(m.key!.id!)!(m))
		}
	}

	private async runReadHistory(target: string, opts: ReadHistoryOptions): Promise<ReadHistoryResult> {
		this.requireSock()
		await this.exigirLiberada(target)
		if (opts.anchor?.remoteJid) {
			await this.exigirLiberada(opts.anchor.remoteJid)
		}

		const started = Date.now()
		const count = Math.min(Math.max(Math.floor(opts.count ?? MAX_ON_DEMAND) || MAX_ON_DEMAND, 1), MAX_ON_DEMAND)
		const maxPages = opts.full ? Math.min(Math.max(Math.floor(opts.maxPages ?? 20) || 20, 1), 200) : 1
		const cutoff = opts.days && opts.days > 0 ? Math.floor(Date.now() / 1000) - opts.days * 86400 : 0

		const candidates = await this.chatJidCandidates(target)
		const known = await oldestForChat(this.id, candidates)
		let anchor: HistoryAnchor | undefined
		if (opts.anchor) {
			anchor = { ...opts.anchor, remoteJid: opts.anchor.remoteJid ?? known?.chat ?? candidates[0] }
		} else if (known?.id) {
			anchor = { id: known.id, fromMe: known.dir === 'out', timestamp: Math.floor(known.t / 1000), remoteJid: known.chat }
		}

		if (!anchor?.id || !anchor.timestamp) {
			throw new Boom(
				'No known message in this chat to page back from. Send or receive one message in the chat, ' +
					'or pass `anchor` ({ id, fromMe, timestamp }) from the oldest message you have stored.',
				{ statusCode: 422 }
			)
		}

		const chatJids = new Set([...candidates, anchor.remoteJid!])
		const first = anchor
		const seen = new Set<string>([first.id])
		const collected: RawMessage[] = []
		let pages = 0
		let reachedStart = false
		let stoppedReason: ReadHistoryResult['stoppedReason'] = opts.full ? 'page-limit' : 'single-page'

		for (; pages < maxPages; ) {
			const remaining = config.history.readBudgetMs - (Date.now() - started)
			if (pages > 0 && remaining < 5000) {
				stoppedReason = 'time-budget'
				break
			}

			const reply = await this.onDemandAndWait(anchor, {
				count,
				origin: opts.origin ?? 'card',
				timeoutMs: Math.min(config.backfill.timeoutMs, Math.max(remaining, 5000))
			})
			if (!reply) {
				if (pages === 0) {
					throw new Boom('The phone did not answer the history request in time (it must be online)', {
						statusCode: 504
					})
				}

				stoppedReason = 'timeout'
				break
			}

			pages++
			// Keep this chat only (defensive: a stale reply for another chat is dropped).
			const page = reply.filter(m => m.key?.remoteJid && chatJids.has(jidNormalizedUser(m.key.remoteJid)))
			// If nothing matched our JIDs, the reply was correlated by request id; accept it only
			// when it is a single chat (the phone addressed it in a form we could not map).
			const singleChat = new Set(reply.map(m => m.key?.remoteJid)).size === 1
			const accepted = page.length ? page : singleChat ? reply : []
			const fresh = accepted.filter(m => m.key?.id && !seen.has(m.key.id))
			let oldest: HistoryAnchor | undefined
			for (const m of fresh) {
				seen.add(m.key!.id!)
				collected.push(m)
				const ts = tsSeconds(m.messageTimestamp)
				if (ts && (!oldest || ts < oldest.timestamp)) {
					oldest = { id: m.key!.id!, fromMe: Boolean(m.key!.fromMe), timestamp: ts, remoteJid: anchor.remoteJid }
				}
			}

			// A short page, or one that does not go further back, is the start of the chat.
			if (!oldest || oldest.timestamp > anchor.timestamp || reply.length < count) {
				reachedStart = true
				stoppedReason = 'start-of-chat'
				if (oldest) {
					anchor = oldest
				}

				break
			}

			anchor = oldest
			if (cutoff && oldest.timestamp < cutoff) {
				stoppedReason = 'days'
				break
			}

			if (pages < maxPages) {
				await sleep(config.backfill.intervalMs)
			}
		}

		if (opts.includeAnchor) {
			const m = await this.pedirAncora(first)
			if (m) {
				collected.push(m)
			}
		}

		collected.sort((a, b) => (tsSeconds(a.messageTimestamp) ?? 0) - (tsSeconds(b.messageTimestamp) ?? 0))
		const moved = anchor.id !== first.id
		return {
			chat: first.remoteJid!,
			anchor: first,
			messages: collected.map(m => summarizeMessage(m as unknown as WAMessage)),
			nextCursor: moved ? anchor : undefined,
			hasMore: !reachedStart,
			complete: reachedStart,
			pages,
			stoppedReason
		}
	}

	stopBackfill(): BackfillStatus {
		this.backfillStop = true
		return this.getBackfillStatus()
	}

	getBackfillStatus(): BackfillStatus {
		return { ...this.backfill }
	}

	getHistorySyncStatus() {
		return {
			platform: this.sock?.authState.creds.platform ?? null,
			full: this.fullSync ? { ...this.fullSync } : null,
			backfill: this.getBackfillStatus()
		}
	}

	/**
	 * JIDs a chat may be keyed under. The target (jid or phone number) is normalized
	 * (device suffix dropped) and expanded with its counterpart identity — pn → mapped
	 * lid, lid → mapped pn — since stored history may use either form.
	 */
	private async chatJidCandidates(target: string): Promise<string[]> {
		const value = String(target).trim()
		let primary: string
		if (value.includes('@')) {
			primary = jidNormalizedUser(value)
			if (!primary) {
				throw new Boom('Invalid chat JID', { statusCode: 400 })
			}
		} else {
			const digits = value.replace(/[^0-9]/g, '')
			if (!digits) {
				throw new Boom('Invalid chat — pass a JID or a phone number', { statusCode: 400 })
			}

			primary = `${digits}@s.whatsapp.net`
		}

		const out = [primary]
		try {
			const mapping = this.sock?.signalRepository.lidMapping
			const other = isPnUser(primary)
				? await mapping?.getLIDForPN(primary)
				: isLidUser(primary)
					? await mapping?.getPNForLID(primary)
					: undefined
			if (other) {
				const normalized = jidNormalizedUser(other)
				if (normalized && !out.includes(normalized)) {
					out.push(normalized)
				}
			}
		} catch {
			// mapping is best-effort
		}

		return out
	}

	private requireSock(): WASocket {
		if (!this.sock || this.status !== 'open') {
			throw new Boom('Session is not connected', { statusCode: 409 })
		}

		return this.sock
	}

	async requestPairingCode(phoneNumber: string): Promise<string> {
		if (!this.sock) {
			throw new Boom('Session socket not started', { statusCode: 409 })
		}

		if (this.sock.authState.creds.registered) {
			throw new Boom('Session is already registered', { statusCode: 409 })
		}

		this.setStatus('pairing')
		return this.sock.requestPairingCode(phoneNumber.replace(/[^0-9]/g, ''))
	}

	async sendMessage(
		jid: string,
		content: AnyMessageContent,
		options?: MiscMessageGenerationOptions
	) {
		await this.exigirLiberada(jid)
		return this.requireSock().sendMessage(jid, content, options)
	}

	async onWhatsApp(...numbers: string[]) {
		return this.requireSock().onWhatsApp(...numbers)
	}

	async presenceSubscribe(jid: string) {
		await this.exigirLiberada(jid)
		return this.requireSock().presenceSubscribe(jid)
	}

	async sendPresenceUpdate(type: 'available' | 'unavailable' | 'composing' | 'recording' | 'paused', jid?: string) {
		if (jid) {
			await this.exigirLiberada(jid)
		}

		return this.requireSock().sendPresenceUpdate(type, jid)
	}

	async readMessages(keys: WAMessageKey[]) {
		for (const k of keys) {
			await this.exigirLiberada(k.remoteJid ?? '')
		}

		return this.requireSock().readMessages(keys)
	}

	/** Groups this session participates in (metadata incl. participants), keyed by jid. */
	async listGroups() {
		this.recusarComCrivo()
		return this.requireSock().groupFetchAllParticipating()
	}

	/** One group's metadata (subject + participants with phoneNumber/lid when known). */
	async groupMetadata(jid: string) {
		this.recusarComCrivo()
		return this.requireSock().groupMetadata(jid)
	}

	/** Leave a group (the session stops receiving and sending there). */
	async leaveGroup(jid: string) {
		this.recusarComCrivo()
		return this.requireSock().groupLeave(jid)
	}

	/** Gracefully stop the socket without deleting credentials (survives restart). */
	async stop(): Promise<void> {
		this.stopped = true
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer)
			this.reconnectTimer = undefined
		}

		// Um start() em andamento perde a vez, senão ele travaria o próximo.
		this.startGeneration++
		this.starting = false
		this.encerrar()
		if (!['idle', 'logged_out', 'close'].includes(this.status)) {
			this.setStatus('close')
		}
	}

	/** Fecha a conexão atual. Solta antes de fechar: os avisos dela deixam de valer na hora. */
	private encerrar(): void {
		const { sock } = this
		this.sock = undefined
		try {
			sock?.end(undefined)
		} catch {
			// já estava fechada
		}
	}

	/** Log out from the phone and clear the WhatsApp registration. */
	async logout(): Promise<void> {
		this.stopped = true
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer)
			this.reconnectTimer = undefined
		}

		try {
			await this.sock?.logout()
		} catch (error) {
			logger.warn({ session: this.id, err: (error as Error).message }, 'logout call failed')
		}

		this.sock = undefined
		this.esquecer()
		await this.resetAuth()
		this.setStatus('logged_out')
	}

	/**
	 * Apaga só as credenciais (``auth/``) para o próximo start parear do zero com QR.
	 * Meta (nome, webhook, eventos) e histórico em disco ficam intactos.
	 */
	private async resetAuth(): Promise<void> {
		this.qrString = undefined
		this.qrDataUrl = undefined
		try {
			await rm(this.paths.authDir, { recursive: true, force: true })
		} catch (error) {
			logger.warn({ session: this.id, err: (error as Error).message }, 'could not clear credentials')
		}
	}
}
