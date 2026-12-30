/** Connection lifecycle state exposed to the panel and API */
export type SessionStatus =
	| 'idle' // created but socket not started yet
	| 'connecting' // socket opening / reconnecting
	| 'qr' // waiting for the QR code to be scanned
	| 'pairing' // waiting for a pairing code to be entered
	| 'open' // connected and ready to send/receive
	| 'close' // disconnected, will attempt to reconnect
	| 'logged_out' // logged out from the phone; needs a fresh QR

/** Events that can be forwarded to a session's webhook */
export type WebhookEvent =
	| 'connection.update'
	| 'creds.update'
	| 'messages.upsert'
	| 'messaging-history.set'
	| 'messages.update'
	| 'messages.delete'
	| 'message-receipt.update'
	| 'messages.reaction'
	| 'presence.update'
	| 'chats.upsert'
	| 'chats.update'
	| 'contacts.upsert'
	| 'contacts.update'
	| 'groups.upsert'
	| 'groups.update'
	| 'group-participants.update'
	| 'call'
	/** Linha com crivo: alguém não liberado escreveu (só nome, número e hora). Sempre enviado. */
	| 'crivo.nova'
	/** Mesma ocasião, mas a pessoa já estava liberada (chegou por outro endereço). */
	| 'crivo.lacuna'
	/** Ao parear: conversas do celular com quem a empresa já conhece (sem texto). */
	| 'crivo.sugeridas'

export const ALL_WEBHOOK_EVENTS: WebhookEvent[] = [
	'connection.update',
	'messages.upsert',
	'messaging-history.set',
	'messages.update',
	'messages.delete',
	'message-receipt.update',
	'messages.reaction',
	'presence.update',
	'chats.upsert',
	'chats.update',
	'contacts.upsert',
	'contacts.update',
	'groups.upsert',
	'groups.update',
	'group-participants.update',
	'call'
]

/** Persisted, on-disk metadata for a session (meta.json) */
export interface SessionMeta {
	/** Global, namespaced id (e.g. "elo-financeiro__vendas"). Also the on-disk folder. */
	id: string
	/** Tenant-facing id (what the owning empresa uses in the API). */
	localId: string
	/** Owning empresa (app) id — undefined for operator-owned sessions. */
	ownerAppId?: string
	/** Owning empresa slug, mirrored for display/namespacing. */
	ownerSlug?: string
	name: string
	webhookUrl?: string
	webhookEvents: WebhookEvent[]
	/** Presente = só as conversas liberadas pelo dono são abertas (ver `sessions/crivo.ts`). */
	crivo?: { liberados: string[]; apelidos?: Record<string, string> }
	createdAt: string
	updatedAt: string
}

/** A comparação do pacote inicial, para a tela de progresso: só contagens. */
export interface AndamentoComparacao {
	/** O QR foi lido (ISO) */
	inicio: string
	/** Último pacote que chegou ou terminou de ser aberto (ISO) */
	ultimo?: string
	pacotes: number
	abertos: number
	falhas: number
	/** 0 a 100, quando o celular informa */
	progresso?: number
	sugeridas: number
}

/** Runtime view of a session returned by the API */
export interface SessionInfo extends Omit<SessionMeta, 'crivo'> {
	/** Só a quantidade: a lista das conversas não sai pela API. */
	crivo?: { ativo: true; liberados: number; conhecidos: number; comparacao?: AndamentoComparacao }
	/** Display name of the owning empresa (admin views only). */
	ownerName?: string
	status: SessionStatus
	/** Connected WhatsApp account JID, once open */
	jid?: string
	/** Display name of the connected account */
	pushName?: string
	/** Phone number (E.164, digits only) of the connected account */
	phoneNumber?: string
	/** Whether a QR code is currently available to scan */
	hasQr: boolean
	lastConnectedAt?: string
	lastDisconnectReason?: string
	/** WhatsApp's DisconnectReason code of the last drop (401 logged out, 440 replaced, 403 forbidden, 408 lost…) */
	lastDisconnectCode?: number
	lastDisconnectAt?: string
	/** Reconnect attempts since the last successful connection */
	reconnectAttempts?: number
}

export interface CreateSessionInput {
	id?: string
	name?: string
	webhookUrl?: string
	webhookEvents?: WebhookEvent[]
	/** Owning empresa — set by the operator when creating on a tenant's behalf. */
	ownerAppId?: string
	ownerSlug?: string
	/** Nasce com o crivo ligado (antes do QR). */
	crivo?: boolean
	/** Com crivo: números (JIDs) que a empresa conhece, para sugerir ao parear. Só na memória. */
	conhecidos?: unknown
}
