import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { config } from '../config.js'
import { logger } from '../logger.js'
import type { WebhookEvent } from '../types.js'

/**
 * Fila em disco dos webhooks que esgotaram as tentativas (o app estava reiniciando,
 * por exemplo, num deploy). Só os eventos de MENSAGEM entram: um connection.update
 * velho entregue depois confundiria o estado da linha. Um drenador tenta de novo, do
 * mais antigo para o mais novo, até entregar. O app é idempotente por mensagem.
 */
export const EVENTOS_DURAVEIS: ReadonlySet<WebhookEvent> = new Set<WebhookEvent>([
	'messages.upsert',
	'messaging-history.set',
	'messages.update',
	'messages.delete',
	'message-receipt.update',
	'messages.reaction'
])

const DIR = join(config.dataDir, 'webhook-pendentes')
const INTERVALO_MS = Number(process.env.WEBHOOK_FILA_INTERVALO_MS ?? 15_000)
const MAX_ARQUIVOS = Number(process.env.WEBHOOK_FILA_MAX_ARQUIVOS ?? 5_000)
const MAX_BYTES = Number(process.env.WEBHOOK_FILA_MAX_BYTES ?? 500 * 1024 * 1024)

interface Pendente {
	url: string
	body: string
	event: string
	session: string
}

type Enviar = (url: string, body: string, event: string, session: string) => Promise<boolean>

export const guardar = async (p: Pendente): Promise<void> => {
	try {
		await mkdir(DIR, { recursive: true })
		const nome = `${Date.now().toString().padStart(15, '0')}-${randomUUID()}.json`
		await writeFile(join(DIR, nome), JSON.stringify(p))
		logger.warn({ event: p.event, session: p.session, arquivo: nome }, 'webhook guardado na fila em disco')
		await aparar()
	} catch (error) {
		logger.error({ err: (error as Error).message, event: p.event, session: p.session }, 'webhook: falha ao guardar na fila')
	}
}

const listar = async (): Promise<string[]> => {
	try {
		return (await readdir(DIR)).filter((n) => n.endsWith('.json')).sort()
	} catch {
		return []
	}
}

/** Teto da fila: descarta os mais antigos (com log) se passar de arquivos ou bytes. */
const aparar = async (): Promise<void> => {
	const nomes = await listar()
	let total = 0
	const tamanhos: number[] = []
	for (const n of nomes) {
		const s = await stat(join(DIR, n)).catch(() => null)
		tamanhos.push(s?.size ?? 0)
		total += s?.size ?? 0
	}
	let i = 0
	while ((nomes.length - i > MAX_ARQUIVOS || total > MAX_BYTES) && i < nomes.length) {
		await rm(join(DIR, nomes[i]), { force: true })
		logger.error({ arquivo: nomes[i] }, 'webhook: fila cheia, o mais antigo foi descartado')
		total -= tamanhos[i]
		i++
	}
}

let rodando = false

/** Entrega os pendentes em ordem; para no primeiro que falhar (o app ainda está fora). */
export const drenar = async (enviar: Enviar): Promise<number> => {
	if (rodando) return 0
	rodando = true
	let entregues = 0
	try {
		for (const nome of await listar()) {
			const caminho = join(DIR, nome)
			let p: Pendente
			try {
				p = JSON.parse(await readFile(caminho, 'utf8')) as Pendente
			} catch {
				await rm(caminho, { force: true })
				continue
			}
			if (!(await enviar(p.url, p.body, p.event, p.session))) break
			await rm(caminho, { force: true })
			entregues++
		}
	} finally {
		rodando = false
	}
	if (entregues) logger.info({ entregues }, 'webhook: fila em disco entregue')
	return entregues
}

export const pendentes = async (): Promise<number> => (await listar()).length

export const iniciarDrenador = (enviar: Enviar): NodeJS.Timeout => {
	const t = setInterval(() => void drenar(enviar), INTERVALO_MS)
	t.unref()
	void drenar(enviar)
	return t
}
