import { type Crivo, ehPessoa, liberada, normal } from './crivo.js'

/**
 * Sugestões do crivo na conexão. O celular manda uma vez só, ao parear, o pacote com as
 * conversas. Ele é aberto na memória, comparado com quem a empresa já conhece (a lista vem do
 * app) e descartado: daqui sai só quem bateu, sem texto de mensagem. Nada vai a disco ou log.
 */
export interface Sugestao {
	jid: string
	alt?: string
	/** Nome salvo no celular do dono ou, sem ele, o do perfil da pessoa. */
	nome?: string
	/** última mensagem, em segundos */
	em: number
	ancora?: { id: string; fromMe: boolean; timestamp: number; remoteJid: string }
}

type Tempo = number | string | { toNumber?: () => number; low?: number } | null | undefined

interface Mensagem {
	key?: { id?: string | null; remoteJid?: string | null; fromMe?: boolean | null } | null
	message?: object | null
	messageStubType?: unknown
	messageTimestamp?: Tempo
	pushName?: string | null
}

export interface Pacote {
	chats: Array<{
		id?: string | null
		name?: string | null
		displayName?: string | null
		pnJid?: string | null
		lidJid?: string | null
		conversationTimestamp?: Tempo
	}>
	messages: Mensagem[]
	lidPnMappings?: Array<{ lid: string; pn: string }>
}

/** INITIAL_BOOTSTRAP, FULL e RECENT: os pacotes que trazem conversas ao parear. */
export const PACOTES_INICIAIS: readonly number[] = [0, 2, 3]

const segundos = (t: Tempo): number => {
	const n = t && typeof t === 'object' ? (t.toNumber?.() ?? t.low) : Number(t)
	return Number.isFinite(n) ? Number(n) : 0
}

const NAO_CONTA = new Set([
	'protocolMessage', 'call', 'callLogMesssage', 'senderKeyDistributionMessage', 'messageContextInfo'
])

/** Conversa de verdade: nem aviso do sistema (chave trocada, ligação perdida), nem protocolo. */
const conta = (m: Mensagem): boolean =>
	!m.messageStubType && Object.entries(m.message ?? {}).some(([tipo, v]) => v && !NAO_CONTA.has(tipo))

export const normalizarConhecidos = (lista: unknown): Set<string> =>
	new Set((Array.isArray(lista) ? lista : []).map(x => (typeof x === 'string' ? normal(x.trim()) : '')).filter(j => j && ehPessoa(j)))

export const sugerir = (
	pacote: Pacote,
	conhecidos: ReadonlySet<string>,
	crivo: Crivo,
	eu: Array<string | null | undefined>
): Sugestao[] => {
	const outro = new Map<string, string>()
	for (const { lid, pn } of pacote.lidPnMappings ?? []) {
		outro.set(normal(lid), normal(pn))
		outro.set(normal(pn), normal(lid))
	}

	const meus = new Set(eu.map(normal).filter(Boolean))
	const batem = new Map<string, Sugestao & { temMensagem?: boolean }>()
	for (const c of pacote.chats) {
		const jid = normal(c.id)
		if (!jid || !ehPessoa(jid) || jid.startsWith('0@')) {
			continue
		}

		const alt = [normal(c.pnJid), normal(c.lidJid), outro.get(jid)].find(j => j && j !== jid && ehPessoa(j))
		if (meus.has(jid) || (alt && meus.has(alt)) || liberada(crivo, jid, alt)) {
			continue
		}

		if (conhecidos.has(jid) || (alt && conhecidos.has(alt))) {
			const nome = (c.name || c.displayName || '').slice(0, 120)
			batem.set(jid, { jid, ...(alt ? { alt } : {}), ...(nome ? { nome } : {}), em: segundos(c.conversationTimestamp) })
		}
	}

	for (const m of pacote.messages) {
		const s = batem.get(normal(m.key?.remoteJid))
		if (!s || !m.key?.id) {
			continue
		}

		s.temMensagem = s.temMensagem ?? false
		if (!conta(m)) {
			continue
		}

		s.temMensagem = true
		const timestamp = segundos(m.messageTimestamp)
		if (!m.key.fromMe && m.pushName && !s.nome) {
			s.nome = m.pushName.slice(0, 120)
		}

		if (timestamp && timestamp > (s.ancora?.timestamp ?? 0)) {
			s.ancora = { id: m.key.id, fromMe: !!m.key.fromMe, timestamp, remoteJid: normal(m.key.remoteJid) }
		}
	}

	// Só avisos do sistema (`false`): os dois nunca conversaram.
	return [...batem.values()]
		.filter(s => s.temMensagem !== false && (s.ancora || s.em))
		.map(({ temMensagem: _, ...s }) => ({ ...s, em: s.ancora?.timestamp ?? s.em }))
}
