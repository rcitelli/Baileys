import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { deflateSync } from 'node:zlib'
import { aesEncryptGCM, hkdf, proto } from '../wa.js'
import { conversasDoPacote } from './sugestoes.js'

// A sessão de verdade, com um socket de mentira: o que uma conversa não liberada deixa no
// disco e no webhook. O disco tem de ficar limpo; no webhook, só o envelope.
process.env.DATA_DIR = await mkdtemp(join(tmpdir(), 'crivo-'))
const { config } = await import('../config.js')
const { SessionManager } = await import('./manager.js')
const { Session } = await import('./session.js')
Session.prototype.start = async () => undefined // sem conexão de verdade

const recebidos: Array<{ event: string; data: unknown }> = []
const servidor = createServer((req, res) => {
	let corpo = ''
	req.on('data', d => (corpo += d))
	req.on('end', () => {
		recebidos.push(JSON.parse(corpo))
		res.end('ok')
	})
})
await new Promise<void>(r => servidor.listen(0, '127.0.0.1', r))
after(() => {
	servidor.close()
	servidor.closeAllConnections()
})

const ANA = '5511911111111@s.whatsapp.net'
const espera = (ms = 300) => new Promise(r => setTimeout(r, ms))

const lerTudo = async (dir: string): Promise<string> => {
	let out = ''
	for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
		const p = join(dir, e.name)
		out += e.name + (e.isDirectory() ? await lerTudo(p) : await readFile(p, 'utf-8'))
	}

	return out
}

test('conversa não liberada não deixa rastro; liberada segue inteira', async () => {
	const manager = new SessionManager()
	const url = `http://127.0.0.1:${(servidor.address() as AddressInfo).port}/w`
	const s = await manager.create({ id: 'dono', webhookUrl: url, crivo: true })
	const sock = {
		ws: new EventEmitter(),
		processar: undefined as unknown as (e: Record<string, unknown>) => Promise<void>,
		ev: { process: (fn: never) => (sock.processar = fn) },
		authState: { creds: { me: { id: '5511900000000:7@s.whatsapp.net', lid: '999:7@lid' } } },
		signalRepository: { lidMapping: { getLIDForPN: async () => null, getPNForLID: async () => null } },
		sendMessage: async () => ({ key: { id: 'E' } }),
		end: () => undefined
	}
	Object.assign(s as object, { sock, status: 'open' })
	;(s as unknown as { bindEvents(x: unknown): void }).bindEvents(sock)

	const msg = (jid: string, texto: string) => ({
		key: { remoteJid: jid, id: texto, fromMe: false },
		messageTimestamp: 100, pushName: 'NomeSecreto', message: { conversation: texto }
	})
	const evento = (jid: string, texto: string) => ({
		'messages.upsert': { type: 'notify', messages: [msg(jid, texto)] },
		'contacts.upsert': [{ id: jid, name: 'NomeSecreto' }],
		'chats.upsert': [{ id: jid, name: 'NomeSecreto' }]
	})

	sock.ws.emit('CB:message', { attrs: { from: '777@lid', sender_pn: '5511933333333@s.whatsapp.net', id: 'A', t: '100', notify: 'NomeSecreto', type: 'text' } })
	await sock.processar(evento('777@lid', 'TextoSecreto'))
	await espera()

	assert.deepEqual(recebidos.map(r => r.event), ['crivo.nova'])
	assert.ok(!JSON.stringify(recebidos).includes('TextoSecreto'))
	const disco = await lerTudo(config.dataDir)
	for (const x of ['TextoSecreto', 'NomeSecreto', '5511933333333', '777@lid']) {
		assert.ok(!disco.includes(x), x)
	}

	assert.equal(s.getContacts().length + s.getChats().length, 0)
	await assert.rejects(s.sendMessage('777@lid', { text: 'oi' }), /não liberada/)
	await assert.rejects(s.listGroups(), /Indisponível/)

	// Libera a Ana pelo número; ela escreve pelo LID.
	recebidos.length = 0
	await manager.setCrivo(s.id, true, [ANA])
	sock.ws.emit('CB:message', { attrs: { from: '111@lid', sender_pn: ANA, id: 'B', t: '101', notify: 'Ana', type: 'text' } })
	await sock.processar(evento('111@lid', 'OiSouAna'))
	await espera()
	assert.deepEqual(recebidos.map(r => r.event), ['messages.upsert'])
	assert.ok((await lerTudo(config.dataDir)).includes('111@lid'))
	await s.sendMessage(ANA, { text: 'oi' })
	assert.deepEqual(s.getInfo().crivo, { ativo: true, liberados: 1 })
	assert.ok(!JSON.stringify(s.getInfo()).includes('5511911111111'))

	// O que a biblioteca guarda na pasta de credenciais, por contato.
	const auth = join(config.dataDir, s.id, 'auth')
	await mkdir(auth, { recursive: true })
	const daConta = ['creds.json', 'pre-key-1.json', 'app-state-sync-key-AAA.json', 'session-5511900000000.0.json', 'device-list-999.json']
	const daAna = ['session-111_1.0.json', 'session-5511911111111.0.json', 'device-list-111.json', 'identity-key-111_1.0.json',
		'lid-mapping-5511911111111.json', 'lid-mapping-111_reverse.json', 'tctoken-111@lid.json',
		'message-secret-111@lid_111@lid_AB.json', 'message-secret-111@lid_111@lid_AB.json.bak']
	const deOutros = ['lid-mapping-5511933333333.json', 'session-777_1.0.json', 'sender-key-1-2@g.us--777_1.0.json', 'tctoken-__index.json']
	for (const n of [...daConta, ...daAna, ...deOutros]) {
		await writeFile(join(auth, n), n === 'creds.json' ? JSON.stringify({ me: sock.authState.creds.me }) : '{}')
	}

	await manager.setCrivo(s.id, true, [ANA])
	assert.deepEqual((await readdir(auth)).sort(), [...daConta, ...daAna].sort())

	// Mudou de ideia: o registro local dela some.
	await manager.setCrivo(s.id, true, [])
	const depois = await lerTudo(config.dataDir)
	assert.ok(!depois.includes('111@lid') && !depois.includes('5511911111111'))
	assert.deepEqual((await readdir(auth)).sort(), daConta.sort())
	await assert.rejects(s.sendMessage(ANA, { text: 'oi' }), /não liberada/)
})

test('ao parear, a lista de conversas do celular sai com nome e sem texto', async () => {
	const saida: string[] = []
	const escrever = process.stdout.write.bind(process.stdout)
	process.stdout.write = ((x: string | Uint8Array, ...r: []) => (saida.push(String(x)), escrever(x, ...r))) as typeof process.stdout.write
	after(() => (process.stdout.write = escrever))

	recebidos.length = 0
	const manager = new SessionManager()
	const url = `http://127.0.0.1:${(servidor.address() as AddressInfo).port}/w`
	const BIA = '5511922222222@s.whatsapp.net'
	const s = await manager.create({ id: 'dono2', webhookUrl: url, crivo: true })
	const sock = {
		ws: new EventEmitter(),
		processar: undefined as unknown as (e: Record<string, unknown>) => Promise<void>,
		ev: { process: (fn: never) => (sock.processar = fn) },
		authState: {
			creds: { me: { id: '5511900000000:7@s.whatsapp.net', lid: '999:7@lid' }, myAppStateKeyId: undefined as string | undefined },
			keys: { set: async (x: object) => void pedidos.push(x) }
		},
		signalRepository: { lidMapping: { getLIDForPN: async () => null, getPNForLID: async () => null } },
		resyncAppState: async (...a: unknown[]) => void pedidos.push(a),
		sendReceipt: async (...a: unknown[]) => void confirmados.push(a),
		end: () => undefined
	}
	const pedidos: unknown[] = []
	const confirmados: unknown[] = []
	Object.assign(s as object, { sock, status: 'open' })
	;(s as unknown as { bindEvents(x: unknown): void }).bindEvents(sock)

	const m = (jid: string, id: string, t: number, extra: object = {}) => ({
		message: { key: { remoteJid: jid, id, fromMe: false }, messageTimestamp: t, pushName: 'NomePerfil', message: { conversation: 'TextoSecreto' }, ...extra }
	})
	const pacote = (conversations: object[], syncType = 0, resto: object = {}) => ({
		'messages.upsert': { type: 'append', messages: [{
			key: { remoteJid: '5511900000000@s.whatsapp.net', id: 'H', fromMe: true },
			message: { protocolMessage: { historySyncNotification: {
				syncType,
				initialHistBootstrapInlinePayload: deflateSync(proto.HistorySync.encode(proto.HistorySync.fromObject({ syncType, conversations, ...resto })).finish())
			} } }
		}] }
	})
	await sock.processar({ 'connection.update': { isNewLogin: true } })
	assert.equal(s.getInfo().crivo?.comparacao?.pacotes, 0)
	await espera()
	recebidos.length = 0
	const conversas = [
		// Escreve pelo LID; nome salvo no celular; a mais nova é a âncora.
		{ id: '111@lid', pnJid: ANA, name: 'Ana Salva', messages: [m('111@lid', 'A1', 200), m('111@lid', 'A2', 300)] },
		// Sem nome salvo no pacote: o da agenda chega depois.
		{ id: BIA, messages: [m(BIA, 'B1', 150)] },
		// Só com aviso do sistema: nunca conversaram.
		{ id: '5511944444444@s.whatsapp.net', name: 'SoAviso', messages: [m('5511944444444@s.whatsapp.net', 'C1', 100, { message: undefined, messageStubType: 39 })] },
		{ id: '1-2@g.us', name: 'GrupoSecreto', messages: [m('1-2@g.us', 'G1', 400)] },
		{ id: '999@lid', name: 'EuMesmo', messages: [m('999@lid', 'E1', 400)] }
	]
	await sock.processar(pacote(conversas))
	await espera()

	const ana = { jid: '111@lid', alt: ANA, nome: 'Ana Salva', em: 300, ancora: { id: 'A2', fromMe: false, timestamp: 300, remoteJid: '111@lid' } }
	const bia = { jid: BIA, nome: 'NomePerfil', em: 150, ancora: { id: 'B1', fromMe: false, timestamp: 150, remoteJid: BIA } }
	// A última mensagem vai junto, e o carimbo da leitura do QR.
	const enviado = recebidos[0]!.data as { pareamento: string; conversas: Array<{ ultima?: { key: { id: string } } }> }
	assert.equal(recebidos.length, 1)
	assert.equal(recebidos[0]!.event, 'crivo.sugeridas')
	const { pareamento } = enviado
	assert.ok(Date.parse(pareamento) > 0)
	assert.deepEqual(enviado.conversas.map(c => c.ultima?.key.id), ['A2', 'B1'])
	assert.deepEqual(enviado.conversas.map(({ ultima, ...c }) => c), [ana, bia])

	// A agenda é pedida uma vez, quando a chave chega; o nome salvo vence o do perfil.
	assert.deepEqual(pedidos, [])
	sock.authState.creds.myAppStateKeyId = 'K'
	await sock.processar({ 'creds.update': {} })
	await sock.processar({
		'contacts.upsert': [{ id: BIA, name: 'Bia Salva' }, { id: '5511977777777@s.whatsapp.net', name: 'SoNaAgenda' }],
		'creds.update': {}
	})
	await espera(1500)
	assert.deepEqual(pedidos, [{ 'app-state-sync-version': { critical_unblock_low: null } }, [['critical_unblock_low'], true]])
	assert.deepEqual(recebidos.slice(1).map(r => r.data), [{ conversas: [{ ...bia, nome: 'Bia Salva' }], pareamento }])

	// Pacote com as mensagens mais velhas: nada muda. Nome de perfil não troca o salvo.
	await sock.processar(pacote([{ id: BIA, messages: [m(BIA, 'B0', 50)] }], 2))
	await sock.processar(pacote([], 4, { pushnames: [{ id: BIA, pushname: 'NomePerfil' }] }))
	await espera()
	assert.equal(recebidos.length, 2)

	// Pacote avisado pelo LID da conta: a confirmação vai ao número dela (a do número a biblioteca já manda).
	assert.deepEqual(confirmados, [])
	const peloLid = pacote([], 3)
	Object.assign(peloLid['messages.upsert'].messages[0]!.key, { remoteJid: '999@lid', id: 'H9' })
	await sock.processar(peloLid)
	await espera()
	assert.deepEqual(confirmados, [['5511900000000@s.whatsapp.net', undefined, ['H9'], 'hist_sync']])

	const rastro = (await lerTudo(join(config.dataDir, s.id))) + saida.join('')
	for (const x of ['TextoSecreto', 'GrupoSecreto', 'SoAviso', 'Ana Salva', 'Bia Salva', 'SoNaAgenda', 'NomePerfil', '5511911111111', '5511922222222', '5511977777777', '111@lid']) {
		assert.ok(!rastro.includes(x), x)
	}
	assert.equal(s.getContacts().length + s.getChats().length, 0)

	// O andamento, para a tela: só contagens.
	const { inicio, ultimo, ...contagem } = s.getInfo().crivo!.comparacao!
	assert.ok(inicio && ultimo)
	assert.deepEqual(contagem, { pacotes: 4, abertos: 4, falhas: 0, progresso: undefined, sugeridas: 2 })

	// Conversas recentes, sem QR: a resposta passa pelo mesmo caminho e traz a última mensagem.
	const pediu: number[][] = []
	Object.assign(sock, { fetchRecentConversations: async (...n: number[]) => (pediu.push(n), 'R') })
	assert.deepEqual(await s.pedirRecentes(20, 5), { requestId: 'R' })
	assert.deepEqual(pediu, [[20, 5]])
	await sock.processar(pacote([{ id: BIA, messages: [m(BIA, 'B9', 900)] }], 9))
	await espera()
	const recente = (recebidos.pop()!.data as { conversas: Array<{ ultima?: { key: { id: string } } }> }).conversas
	assert.deepEqual(recente.map(c => c.ultima?.key.id), ['B9'])

	// Um "pacote" vindo de outra pessoa é ignorado.
	const falso = pacote([{ id: '5511966666666@s.whatsapp.net', messages: [m('5511966666666@s.whatsapp.net', 'F', 9)] }])
	falso['messages.upsert'].messages[0]!.key.fromMe = false
	await sock.processar(falso)
	await espera()
	assert.equal(recebidos.length, 2)
})

test('a última mensagem da conversa liberada volta junto do histórico, sem passar ao vivo', async () => {
	recebidos.length = 0
	const url = `http://127.0.0.1:${(servidor.address() as AddressInfo).port}/w`
	const manager = new SessionManager()
	const s = await manager.create({ id: 'dono3', webhookUrl: url, crivo: true })
	await manager.setCrivo(s.id, true, [ANA])
	const x = s as unknown as { sock: unknown; bindEvents(k: unknown): void; onDemandAndWait: unknown }
	const msg = (id: string, t: number) => ({ key: { remoteJid: ANA, id, fromMe: false }, messageTimestamp: t, message: { conversation: id } })
	const sock = {
		ws: new EventEmitter(),
		processar: undefined as unknown as (e: Record<string, unknown>) => Promise<void>,
		ev: { process: (fn: never) => (sock.processar = fn) },
		authState: { creds: { me: { id: '5511900000000:7@s.whatsapp.net' } } },
		signalRepository: { lidMapping: { getLIDForPN: async () => null, getPNForLID: async () => null } },
		requestPlaceholderResend: async (k: { id: string }) => {
			await sock.processar({ 'messages.upsert': { type: 'notify', messages: [msg(k.id, 300)] } })
			return 'R'
		},
		end: () => undefined
	}
	Object.assign(s as object, { sock, status: 'open' })
	x.bindEvents(sock)
	x.onDemandAndWait = async () => [msg('velha', 200)]
	const anchor = { id: 'ultima', fromMe: false, timestamp: 300, remoteJid: ANA }
	const com = await s.readChatHistory(ANA, { anchor, includeAnchor: true })
	assert.deepEqual(com.messages.map(m => (m as { key?: { id?: string } }).key?.id), ['velha', 'ultima'])
	assert.equal((await s.readChatHistory(ANA, { anchor })).messages.length, 1)
	await espera()
	assert.equal(recebidos.length, 0)
	await assert.rejects(s.readChatHistory('5511933333333@s.whatsapp.net', { anchor, includeAnchor: true }), /não liberada/)
})

test('em qualquer aparelho a lista traz a última mensagem da conversa', () => {
	const m = (id: string, t: number) => ({ key: { remoteJid: ANA, id, fromMe: false }, messageTimestamp: t, message: { conversation: id } })
	const pacote = { chats: [{ id: ANA }], messages: [m('velha', 100), m('nova', 200)] }
	assert.equal((conversasDoPacote(pacote, [])[0]!.ultima as { key: { id: string } }).key.id, 'nova')
})

test('a última mensagem vai uma vez ao app e sai da memória', async () => {
	recebidos.length = 0
	const url = `http://127.0.0.1:${(servidor.address() as AddressInfo).port}/w`
	const s = await new SessionManager().create({ id: 'dono4', webhookUrl: url, crivo: true })
	const x = s as unknown as { sock: unknown; agenda: Map<string, string>; conversas: Map<string, { ultima?: object }>; juntar(p: object): void; enviarConversas(): Promise<void> }
	x.sock = { authState: { creds: { platform: 'android', me: { id: '5511900000000:7@s.whatsapp.net' } } }, end: () => undefined }
	const m = (id: string, t: number) => ({ key: { remoteJid: ANA, id, fromMe: false }, messageTimestamp: t, message: { conversation: `texto ${id}` } })
	x.juntar({ chats: [{ id: ANA }], messages: [m('nova', 200)] })
	await x.enviarConversas()
	// Pacote mais velho e nome que chega depois: a mensagem não volta à memória nem é reenviada.
	x.juntar({ chats: [{ id: ANA }], messages: [m('velha', 100)] })
	x.agenda.set(ANA, 'Ana Salva')
	await x.enviarConversas()
	const itens = recebidos.map(r => (r.data as { conversas: Array<{ nome?: string; ancora: { id: string }; ultima?: { text?: string; message?: object } }> }).conversas[0]!)
	assert.deepEqual(itens.map(i => [i.nome, i.ancora.id, i.ultima?.message]), [[undefined, 'nova', { conversation: 'texto nova' }], ['Ana Salva', 'nova', undefined]])
	assert.equal(x.conversas.get(ANA)!.ultima, undefined)
	assert.ok(!(await lerTudo(join(config.dataDir, s.id))).includes('texto'))
})

test('o histórico é pedido pelo número, mesmo quando a conversa é conhecida pelo LID', async () => {
	const s = await new SessionManager().create({ id: 'dono5' })
	const pedidos: string[] = []
	let numero: string | null = ANA.replace('@', ':0@')
	const x = s as unknown as { sock: unknown; status: string; pedirHistorico(n: number, a: object): Promise<string> }
	x.sock = {
		signalRepository: { lidMapping: { getPNForLID: async () => numero, getLIDForPN: async () => null } },
		fetchMessageHistory: async (_n: number, k: { remoteJid: string }) => (pedidos.push(k.remoteJid), 'R'),
		end: () => undefined
	}
	x.status = 'open'
	const ancora = { id: 'A', fromMe: false, timestamp: 9, remoteJid: '111@lid' }
	await x.pedirHistorico(50, ancora)
	numero = null
	await x.pedirHistorico(50, ancora)
	assert.deepEqual(pedidos, [ANA, '111@lid'])
})

test('pedido de arquivo: a resposta sai marcada, mesmo atrasada e depois de outra', async () => {
	const s = await new SessionManager().create({ id: 'dono6' })
	let n = 0
	const x = s as unknown as { sock: unknown; status: string; onDemandAndWait(a: object, o: object): Promise<unknown>; settlePending(d: object): string | undefined }
	x.sock = {
		signalRepository: { lidMapping: { getPNForLID: async () => null, getLIDForPN: async () => null } },
		fetchMessageHistory: async () => `R${++n}`,
		end: () => undefined
	}
	x.status = 'open'
	const a = { id: 'A', fromMe: false, timestamp: 9, remoteJid: ANA }
	const chega = (id: string) => x.settlePending({ syncType: 6, peerDataRequestSessionId: id, messages: [{ key: { remoteJid: ANA } }] })
	assert.equal(await x.onDemandAndWait(a, { origin: 'arquivo', timeoutMs: 20 }), undefined)
	const segundo = x.onDemandAndWait(a, { origin: 'arquivo', timeoutMs: 2_000 })
	await new Promise(r => setTimeout(r, 20))
	assert.equal(chega('R1'), 'arquivo')
	assert.equal(chega('R2'), 'arquivo')
	assert.equal((await segundo as unknown[]).length, 1)
	assert.equal(await x.onDemandAndWait(a, { origin: 'card', timeoutMs: 20 }), undefined)
	assert.equal(chega('R3'), undefined)
})

test('reenvio de arquivo: devolve o endereço novo, diz por que não veio e respeita o crivo', async () => {
	const s = await new SessionManager().create({ id: 'reenvio' })
	s.setCrivo({ liberados: [ANA], apelidos: {} })
	const ev = new EventEmitter()
	const mediaKey = Buffer.alloc(32, 7).toString('base64')
	let resultado = proto.MediaRetryNotification.ResultType.SUCCESS
	const pedidos: string[] = []
	Object.assign(s, {
		status: 'open',
		sock: {
			end: () => undefined,
			ev,
			authState: { creds: { me: { id: '5511900000000:7@s.whatsapp.net' } } },
			signalRepository: { lidMapping: { getLIDForPN: async () => null, getPNForLID: async () => null } },
			sendNode: async (no: { attrs: { id: string }; content: Array<{ tag: string; attrs: { jid: string } }> }) => {
				pedidos.push(no.content.find(c => c.tag === 'rmr')!.attrs.jid)
				const ok = resultado === proto.MediaRetryNotification.ResultType.SUCCESS
				const claro = proto.MediaRetryNotification.encode({
					stanzaId: no.attrs.id,
					directPath: ok ? '/v/novo' : undefined,
					result: resultado
				}).finish()
				const iv = Buffer.alloc(12, 1)
				const chave = hkdf(Buffer.from(mediaKey, 'base64'), 32, { info: 'WhatsApp Media Retry Notification' })
				const ciphertext = aesEncryptGCM(claro, chave, iv, Buffer.from(no.attrs.id))
				ev.emit('messages.media-update', [{ key: { id: no.attrs.id }, media: { ciphertext, iv } }])
			}
		}
	})
	const m = { id: 'M1', fromMe: false, mediaKey }
	assert.deepEqual(await s.reenviarMidia(ANA, m), { directPath: '/v/novo' })
	resultado = proto.MediaRetryNotification.ResultType.NOT_FOUND
	assert.deepEqual(await s.reenviarMidia(ANA, m), { falha: 'NOT_FOUND' })
	assert.deepEqual(pedidos, [ANA, ANA])
	assert.equal(ev.listenerCount('messages.media-update'), 0)
	await assert.rejects(s.reenviarMidia('5511922222222@s.whatsapp.net', m), /não liberada/)
})
