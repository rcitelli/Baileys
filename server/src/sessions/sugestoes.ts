import { ehPessoa, normal } from './crivo.js'

/**
 * A lista de conversas ao conectar, como no WhatsApp Web. O celular manda ao parear os pacotes
 * com as conversas: eles são abertos na memória e daqui sai cada conversa individual (nome,
 * número e data da última mensagem), sem texto, para o dono decidir (no WhatsApp comum,
 * vai junto a última mensagem: ver `guardaUltima`). Nada vai a disco ou log.
 */
export interface Conversa {
	jid: string
	alt?: string
	/** Nome salvo no celular do dono ou, sem ele, o do perfil da pessoa. */
	nome?: string
	/** O nome é o da agenda (o do perfil não o substitui). */
	salvo?: boolean
	/** última mensagem, em segundos */
	em: number
	ancora?: { id: string; fromMe: boolean; timestamp: number; remoteJid: string }
	/** A própria mensagem da âncora, só no WhatsApp comum (ver `guardaUltima`). */
	ultima?: object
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
	/** Nomes de perfil (só no pacote PUSH_NAME). */
	contacts?: Array<{ id?: string | null; notify?: string | null }>
	syncType?: number | null
	lidPnMappings?: Array<{ lid: string; pn: string }>
}

/**
 * No WhatsApp Business o celular devolve depois a última mensagem de uma conversa, pela chave.
 * O comum não devolve: a hora de trazê-la é a da sincronização. Sem saber qual é, não se traz.
 */
export const guardaUltima = (platform?: string | null): boolean => !!platform && !['smba', 'smbi'].includes(platform)

export const PUSH_NAME = 4
/** INITIAL_BOOTSTRAP, FULL e RECENT trazem as conversas; PUSH_NAME, os nomes de perfil. */
export const PACOTES_INICIAIS: readonly number[] = [0, 2, 3, PUSH_NAME]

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

/** Os nomes que vieram, por endereço. */
export const nomes = (contatos: Array<{ id?: string | null; lid?: string | null; phoneNumber?: string | null; nome?: string | null }>): Map<string, string> => {
	const out = new Map<string, string>()
	for (const c of contatos) {
		const nome = (c.nome ?? '').trim().slice(0, 120)
		for (const jid of nome ? [c.id, c.lid, c.phoneNumber].map(normal) : []) {
			if (jid && ehPessoa(jid)) {
				out.set(jid, nome)
			}
		}
	}

	return out
}

/** Todas as conversas individuais do pacote. Grupos, status e a própria conta ficam de fora. */
export const conversasDoPacote = (pacote: Pacote, eu: Array<string | null | undefined>, comUltima = false): Conversa[] => {
	const outro = new Map<string, string>()
	for (const { lid, pn } of pacote.lidPnMappings ?? []) {
		outro.set(normal(lid), normal(pn))
		outro.set(normal(pn), normal(lid))
	}

	const meus = new Set(eu.map(normal).filter(Boolean))
	const achadas = new Map<string, Conversa & { temMensagem?: boolean }>()
	for (const c of pacote.chats) {
		const jid = normal(c.id)
		if (!jid || !ehPessoa(jid) || jid.startsWith('0@')) {
			continue
		}

		const alt = [normal(c.pnJid), normal(c.lidJid), outro.get(jid)].find(j => j && j !== jid && ehPessoa(j))
		if (meus.has(jid) || (alt && meus.has(alt))) {
			continue
		}

		const nome = (c.name || c.displayName || '').slice(0, 120)
		achadas.set(jid, {
			jid,
			...(alt ? { alt } : {}),
			...(nome ? { nome, salvo: true } : {}),
			em: segundos(c.conversationTimestamp)
		})
	}

	for (const m of pacote.messages) {
		const s = achadas.get(normal(m.key?.remoteJid))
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
			if (comUltima) {
				s.ultima = m
			}
		}
	}

	// Só avisos do sistema (`false`): os dois nunca conversaram.
	return [...achadas.values()]
		.filter(s => s.temMensagem !== false && (s.ancora || s.em))
		.map(({ temMensagem: _, ...s }) => ({ ...s, em: s.ancora?.timestamp ?? s.em }))
}
