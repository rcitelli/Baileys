import { isJidBroadcast, isJidGroup, isJidNewsletter, jidNormalizedUser } from '../wa.js'

/**
 * Crivo do dono (linha particular). A sessão com crivo começa com tudo bloqueado: só a
 * conversa que o dono liberou é aberta. Três camadas, nesta ordem:
 *
 * 1. `deveIgnorar`: a mensagem de conversa não liberada é descartada ANTES da
 *    descriptografia (`shouldIgnoreJid` da biblioteca). O texto nunca é lido.
 * 2. `conversaNova`: do envelope dela (que já vem aberto) saem só nome, número e hora, para
 *    o app perguntar ao dono. Nada disso é gravado aqui.
 * 3. `filtrarEventos`: o que ainda chegar (nota para si mesmo, contatos, grupos) é tirado
 *    dos eventos antes do histórico e do webhook.
 *
 * Ao parear, o pacote inicial do celular é comparado com quem a empresa conhece: ver `sugestoes.ts`.
 */
export interface Crivo {
	/** JIDs normalizados (número e LID) das conversas liberadas pelo dono. */
	liberados: string[]
	/** Outro endereço (LID ou número) da mesma pessoa → o que está em `liberados`. */
	apelidos?: Record<string, string>
}

export interface ConversaNova {
	jid: string
	alt?: string
	/** Nome do perfil de quem escreveu (ausente na mensagem enviada pelo dono). */
	nome?: string
	fromMe: boolean
	/** segundos */
	em: number
	ancora: { id: string; fromMe: boolean; timestamp: number; remoteJid: string }
}

export const normal = (jid: string | null | undefined): string => (jid ? (jidNormalizedUser(jid) ?? '') : '')

export const normalizarLiberados = (lista: unknown): string[] => {
	if (!Array.isArray(lista)) {
		return []
	}

	const out = new Set<string>()
	for (const bruto of lista) {
		const jid = typeof bruto === 'string' ? normal(bruto.trim()) : ''
		if (jid && ehPessoa(jid)) {
			out.add(jid)
		}
	}

	return [...out]
}

/** Conversa individual (número, LID ou as versões hospedadas deles). */
export const ehPessoa = (jid: string): boolean => /@(s\.whatsapp\.net|c\.us|lid|hosted|hosted\.lid)$/.test(jid) && !jid.startsWith('@')

const ehConversa = (jid: string): boolean =>
	ehPessoa(jid) || !!isJidGroup(jid) || !!isJidBroadcast(jid) || !!isJidNewsletter(jid) || jid.endsWith('@bot')

export const liberada = (crivo: Crivo, ...jids: Array<string | null | undefined>): boolean =>
	jids.some(j => {
		const n = normal(j)
		if (!n) {
			return false
		}

		const dono = crivo.apelidos && Object.hasOwn(crivo.apelidos, n) ? crivo.apelidos[n]! : n
		return crivo.liberados.includes(n) || crivo.liberados.includes(dono)
	})

/** Os apelidos que ainda apontam para alguém liberado (os outros caem com a pessoa). */
export const apelidosVivos = (apelidos: unknown, liberados: string[]): Record<string, string> =>
	Object.fromEntries(
		Object.entries((apelidos ?? {}) as Record<string, unknown>).filter(
			(par): par is [string, string] => typeof par[1] === 'string' && liberados.includes(par[1])
		)
	)

/**
 * O contato liberado apareceu com outro endereço: aprende, senão a biblioteca descartaria a
 * mensagem dele. Devolve o crivo novo, ou `undefined` se não há nada a aprender.
 */
export const aprenderApelido = (crivo: Crivo, a?: string | null, b?: string | null): Crivo | undefined => {
	const [x, y] = [normal(a), normal(b)]
	if (!x || !y || x === y || !ehPessoa(x) || !ehPessoa(y) || liberada(crivo, x) === liberada(crivo, y)) {
		return undefined
	}

	const [conhecido, novo] = liberada(crivo, x) ? [x, y] : [y, x]
	const alvo = crivo.liberados.includes(conhecido) ? conhecido : crivo.apelidos![conhecido]!
	return { ...crivo, apelidos: { ...crivo.apelidos, [novo]: alvo } }
}

/** A conversa e o outro endereço dela, tirados do envelope. */
export const enderecos = (
	attrs: Record<string, string | undefined>,
	eu: Array<string | null | undefined>
): { fromMe: boolean; jid: string; alt: string } => {
	const fromMe = eu.some(e => !!normal(e) && normal(e) === normal(attrs.from))
	return {
		fromMe,
		jid: normal(fromMe ? attrs.recipient : attrs.from),
		alt: normal(
			fromMe
				? attrs.peer_recipient_pn || attrs.recipient_pn || attrs.peer_recipient_lid || attrs.recipient_lid
				: attrs.sender_pn || attrs.participant_pn || attrs.sender_lid || attrs.participant_lid
		)
	}
}

type Gravaveis = Record<string, Record<string, unknown> | undefined>

/**
 * O que a biblioteca pode gravar em disco. A agenda do celular chega como pares
 * número ↔ LID: só ficam os dos liberados e os da própria conta (o resto vive na memória).
 */
export const filtrarChaves = (crivo: Crivo, dados: Gravaveis, eu: Array<string | null | undefined>): Gravaveis => {
	if (dados.tctoken?.__index) {
		// A lista de todos os contatos com `tctoken` (só serve para a faxina da biblioteca).
		const { __index: _, ...tctoken } = dados.tctoken
		dados = { ...dados, tctoken }
	}

	const pares = dados['lid-mapping']
	if (!pares) {
		return dados
	}

	const usuario = (j: string) => j.split('@')[0]!.split(':')[0]!
	const pode = new Set(
		[...crivo.liberados, ...Object.keys(crivo.apelidos ?? {}), ...eu.map(normal)].filter(Boolean).map(usuario)
	)
	const ficam = Object.entries(pares).filter(
		([id, valor]) => valor === null || pode.has(id.replace(/_reverse$/, '')) || pode.has(String(valor))
	)
	return { ...dados, 'lid-mapping': Object.fromEntries(ficam) }
}

/** `eu`: o número e o LID da própria conta (avisos da conta e pedidos ao celular vêm dela). */
export const deveIgnorar = (crivo: Crivo, jid: string, eu: Array<string | null | undefined>): boolean => {
	const n = normal(jid)
	if (!n || !ehConversa(n) || /^(0|server)@/.test(n)) {
		return false // endereço do próprio WhatsApp, não uma conversa
	}

	if (eu.some(e => normal(e) === n)) {
		return false
	}

	return !liberada(crivo, n)
}

/** O envelope (atributos) de uma mensagem de conversa ainda não liberada. */
export const conversaNova = (
	crivo: Crivo,
	attrs: Record<string, string | undefined>,
	eu: Array<string | null | undefined>
): ConversaNova | undefined => {
	const { id } = attrs
	if (!attrs.from || !id || attrs.category === 'peer' || attrs.edit || attrs.type === 'reaction') {
		return undefined
	}

	const { fromMe, jid, alt } = enderecos(attrs, eu)
	if (!jid || !ehPessoa(jid) || /^0@/.test(jid) || eu.some(e => normal(e) === jid)) {
		return undefined
	}

	if (liberada(crivo, jid, alt)) {
		return undefined
	}

	const em = Number(attrs.t) || Math.floor(Date.now() / 1000)
	return {
		jid,
		...(alt && alt !== jid ? { alt } : {}),
		...(!fromMe && attrs.notify ? { nome: attrs.notify.slice(0, 120) } : {}),
		fromMe,
		em,
		ancora: { id, fromMe, timestamp: em, remoteJid: jid }
	}
}

/** Registro de ligação (perdida ou em curso): o crivo deixa ligações sempre de fora. */
const ehLigacao = (bruta: object): boolean => {
	const m = bruta as { messageStubType?: unknown; message?: Record<string, unknown> | null }
	return (
		[40, 41, 45, 46].includes(Number(m.messageStubType)) || // CALL_MISSED_*
		['call', 'callLogMesssage'].some(k => !!m.message?.[k])
	)
}

type Chave = { remoteJid?: string | null; remoteJidAlt?: string | null }

/**
 * Os eventos sem nada de conversa não liberada. O que não está previsto aqui some
 * (contatos, conversas, grupos, presença, ligações): na dúvida, não passa.
 */
export const filtrarEventos = (crivo: Crivo, eventos: Record<string, unknown>): Record<string, unknown> => {
	const passa = (k?: Chave | null) => !!k && liberada(crivo, k.remoteJid, k.remoteJidAlt)
	const out: Record<string, unknown> = {}
	for (const nome of ['creds.update', 'connection.update']) {
		if (eventos[nome] !== undefined) {
			out[nome] = eventos[nome]
		}
	}

	const upsert = eventos['messages.upsert'] as { messages?: Array<{ key?: Chave }> } | undefined
	const mensagens = upsert?.messages?.filter(m => passa(m.key) && !ehLigacao(m)) ?? []
	if (mensagens.length) {
		out['messages.upsert'] = { ...upsert, messages: mensagens }
	}

	for (const nome of ['messages.update', 'message-receipt.update', 'messages.reaction']) {
		const lista = eventos[nome]
		const ficam = Array.isArray(lista) ? lista.filter(x => passa((x as { key?: Chave })?.key)) : []
		if (ficam.length) {
			out[nome] = ficam
		}
	}

	const apagadas = eventos['messages.delete'] as { keys?: Chave[] } | undefined
	const chaves = Array.isArray(apagadas?.keys) ? apagadas.keys.filter(passa) : []
	if (chaves.length) {
		out['messages.delete'] = { keys: chaves }
	}

	const hist = eventos['messaging-history.set'] as { messages?: Array<{ key?: Chave }> } | undefined
	if (hist) {
		// `chats`/`contacts` trazem nomes de outras conversas: nunca passam.
		out['messaging-history.set'] = { ...hist, messages: hist.messages?.filter(m => passa(m.key) && !ehLigacao(m)) ?? [], chats: [], contacts: [] }
	}

	return out
}
