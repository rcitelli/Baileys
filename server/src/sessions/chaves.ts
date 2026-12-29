import { readdir, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { Crivo } from './crivo.js'

/** Registros da biblioteca cujo nome de arquivo começa pelo número (ou LID) de alguém. */
const DE_ALGUEM = /^(?:session|identity-key|device-list|lid-mapping|tctoken|message-secret)-(\d+)/
/** De grupos (que o crivo não abre) e a lista de quem tem `tctoken`. */
const SEMPRE_FORA = /^(?:sender-key-|tctoken-__index)/

const usuario = (jid: unknown): string => (typeof jid === 'string' ? jid.split('@')[0]!.split(':')[0]! : '')

/**
 * Apaga da pasta de credenciais o que a biblioteca guardou de quem não está liberado. Ficam a
 * própria conta e o WhatsApp (`0`). Quem for liberado de novo tem a chave refeita.
 */
export const purgeChaves = async (authDir: string, crivo: Crivo): Promise<void> => {
	const nomes = await readdir(authDir).catch(() => [] as string[])
	const creds = await readFile(join(authDir, 'creds.json'), 'utf-8')
		.then(t => JSON.parse(t) as { me?: { id?: string; lid?: string } })
		.catch(() => undefined)
	const ficam = new Set(
		['0', creds?.me?.id, creds?.me?.lid, ...crivo.liberados, ...Object.keys(crivo.apelidos ?? {})].map(usuario)
	)
	for (const nome of nomes) {
		const dono = DE_ALGUEM.exec(nome)?.[1]
		if (SEMPRE_FORA.test(nome) || (dono && !ficam.has(dono))) {
			await unlink(join(authDir, nome)).catch((e: NodeJS.ErrnoException) => {
				if (e.code !== 'ENOENT') {
					throw e
				}
			})
		}
	}
}
