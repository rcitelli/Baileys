import type { Logger } from '../logger.js'

/**
 * O registro da biblioteca numa linha com crivo. As mensagens de erro dela citam números e
 * podem citar textos: daqui só sai o aviso fixo (sem dígitos nem endereços) e o tipo do erro.
 * Sem isso, uma falha ao abrir o que o celular manda ao parear ficava invisível.
 */
const limpo = (texto: string): string =>
	texto
		.replace(/"[^"]*"/g, '"…"')
		.replace(/\S*@\S*/g, '…')
		.replace(/\d{3,}\S*/g, '…')
		.slice(0, 120)

const palavra = (v: unknown): string | undefined => (typeof v === 'string' && /^[A-Za-z_]{1,40}$/.test(v) ? v : undefined)

export const registroMudo = (logger: Logger, session: string) => {
	const sai = (nivel: 'warn' | 'error') => (obj: unknown, msg?: string) => {
		const o = (typeof obj === 'object' && obj ? obj : {}) as Record<string, unknown>
		const erro = (o.err ?? o.error ?? (obj instanceof Error ? obj : undefined)) as
			| { name?: unknown; code?: unknown }
			| undefined
		logger[nivel](
			{ session, erro: palavra(erro?.name), codigo: palavra(erro?.code), cifra: palavra(o.messageType) },
			`crivo/biblioteca: ${limpo(msg ?? (typeof obj === 'string' ? obj : ''))}`
		)
	}

	const nada = () => undefined
	const mudo = { level: 'warn', child: () => mudo, trace: nada, debug: nada, info: nada, warn: sai('warn'), error: sai('error') } as {
		level: string
		child(o: Record<string, unknown>): typeof mudo
	} & Record<'trace' | 'debug' | 'info' | 'warn' | 'error', (obj: unknown, msg?: string) => void>
	return mudo
}
