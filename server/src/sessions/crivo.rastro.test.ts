import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { deflateSync } from 'node:zlib'
import { proto } from '../wa.js'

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
	assert.deepEqual(s.getInfo().crivo, { ativo: true, liberados: 1, conhecidos: 0 })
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

test('sugestões ao parear: só quem a empresa conhece sai da memória', async () => {
	const saida: string[] = []
	const escrever = process.stdout.write.bind(process.stdout)
	process.stdout.write = ((x: string | Uint8Array, ...r: []) => (saida.push(String(x)), escrever(x, ...r))) as typeof process.stdout.write
	after(() => (process.stdout.write = escrever))

	recebidos.length = 0
	const manager = new SessionManager()
	const url = `http://127.0.0.1:${(servidor.address() as AddressInfo).port}/w`
	const BIA = '5511922222222@s.whatsapp.net'
	const s = await manager.create({ id: 'dono2', webhookUrl: url, crivo: true, conhecidos: [ANA, BIA, '5511944444444@s.whatsapp.net', '1-2@g.us', 7] })
	assert.deepEqual(s.getInfo().crivo, { ativo: true, liberados: 0, conhecidos: 3 })
	const sock = {
		ws: new EventEmitter(),
		processar: undefined as unknown as (e: Record<string, unknown>) => Promise<void>,
		ev: { process: (fn: never) => (sock.processar = fn) },
		authState: { creds: { me: { id: '5511900000000:7@s.whatsapp.net', lid: '999:7@lid' } } },
		signalRepository: { lidMapping: { getLIDForPN: async () => null, getPNForLID: async () => null } },
		end: () => undefined
	}
	Object.assign(s as object, { sock, status: 'open' })
	;(s as unknown as { bindEvents(x: unknown): void }).bindEvents(sock)

	const m = (jid: string, id: string, t: number, extra: object = {}) => ({
		message: { key: { remoteJid: jid, id, fromMe: false }, messageTimestamp: t, pushName: 'NomePerfil', message: { conversation: 'TextoSecreto' }, ...extra }
	})
	const pacote = (conversations: object[]) => ({
		'messages.upsert': { type: 'append', messages: [{
			key: { remoteJid: '5511900000000@s.whatsapp.net', id: 'H', fromMe: true },
			message: { protocolMessage: { historySyncNotification: {
				syncType: 0,
				initialHistBootstrapInlinePayload: deflateSync(proto.HistorySync.encode(proto.HistorySync.fromObject({ syncType: 0, conversations })).finish())
			} } }
		}] }
	})
	await sock.processar({ 'connection.update': { isNewLogin: true } })
	assert.equal(s.getInfo().crivo?.comparacao?.pacotes, 0)
	await espera()
	recebidos.length = 0
	const conversas = [
		// Conhecida, escreve pelo LID; nome salvo no celular; a mais nova é a âncora.
		{ id: '111@lid', pnJid: ANA, name: 'Ana Salva', messages: [m('111@lid', 'A1', 200), m('111@lid', 'A2', 300)] },
		// Conhecida, sem nome salvo.
		{ id: BIA, messages: [m(BIA, 'B1', 150)] },
		// Conhecida, mas só com aviso do sistema: nunca conversaram.
		{ id: '5511944444444@s.whatsapp.net', name: 'SoAviso', messages: [m('5511944444444@s.whatsapp.net', 'C1', 100, { message: undefined, messageStubType: 39 })] },
		// Pessoal e grupo.
		{ id: '5511933333333@s.whatsapp.net', name: 'NomeSecreto', messages: [m('5511933333333@s.whatsapp.net', 'P1', 400)] },
		{ id: '1-2@g.us', name: 'GrupoSecreto', messages: [m('1-2@g.us', 'G1', 400)] }
	]
	await sock.processar(pacote(conversas))
	await espera()

	assert.deepEqual(recebidos.map(r => [r.event, r.data]), [['crivo.sugeridas', { conversas: [
		{ jid: '111@lid', alt: ANA, nome: 'Ana Salva', em: 300, ancora: { id: 'A2', fromMe: false, timestamp: 300, remoteJid: '111@lid' } },
		{ jid: BIA, nome: 'NomePerfil', em: 150, ancora: { id: 'B1', fromMe: false, timestamp: 150, remoteJid: BIA } }
	] }]])
	const rastro = (await lerTudo(join(config.dataDir, s.id))) + saida.join('')
	for (const x of ['TextoSecreto', 'NomeSecreto', 'GrupoSecreto', 'SoAviso', 'Ana Salva', 'NomePerfil', '5511933333333', '5511911111111', '5511922222222', '111@lid']) {
		assert.ok(!rastro.includes(x), x)
	}
	assert.equal(s.getContacts().length + s.getChats().length, 0)

	// O andamento, para a tela: só contagens.
	const { inicio, ultimo, ...contagem } = s.getInfo().crivo!.comparacao!
	assert.ok(inicio && ultimo)
	assert.deepEqual(contagem, { pacotes: 1, abertos: 1, falhas: 0, progresso: undefined, sugeridas: 2 })

	// O pacote repetido não repete o aviso; sem a lista (crivo desligado e religado), nada sai.
	await sock.processar(pacote(conversas))
	await espera()
	assert.equal(recebidos.length, 1)
	await manager.setCrivo(s.id, false, undefined)
	await manager.setCrivo(s.id, true, [])
	await sock.processar(pacote(conversas))
	await espera()
	assert.equal(recebidos.length, 1)

	// Um "pacote" vindo de outra pessoa é ignorado.
	s.setConhecidos([ANA])
	const falso = pacote(conversas)
	falso['messages.upsert'].messages[0]!.key.fromMe = false
	await sock.processar(falso)
	await espera()
	assert.ok(!recebidos.some(r => r.event === 'crivo.sugeridas' && r !== recebidos[0]))
})
