import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

process.env.DATA_DIR = await mkdtemp(join(tmpdir(), 'conexao-'))
const { SessionManager } = await import('./manager.js')
const { Session } = await import('./session.js')
Session.prototype.start = async () => undefined // sem conexão de verdade

const socket = () => {
	const sock = {
		fechada: false,
		ws: new EventEmitter(),
		processar: undefined as unknown as (e: Record<string, unknown>) => Promise<void>,
		ev: { process: (fn: never) => (sock.processar = fn) },
		authState: { creds: {} },
		end: () => void (sock.fechada = true)
	}
	return sock
}

test('a conexão trocada não muda o estado nem reconecta por cima da atual', async () => {
	const s = await new SessionManager().create({ id: 'linha' })
	const x = s as unknown as {
		sock: unknown
		reconnectTimer?: unknown
		starting: boolean
		stopped: boolean
		status: string
		bindEvents(k: unknown): void
	}
	const velha = socket()
	x.sock = velha
	x.bindEvents(velha)
	await velha.processar({ 'connection.update': { connection: 'open' } })
	assert.equal(x.status, 'open')

	x.starting = true
	await s.stop()
	assert.ok(velha.fechada)
	assert.equal(x.status, 'close') // senão o start() seguinte acharia que já está aberta
	assert.equal(x.starting, false)

	const nova = socket()
	x.stopped = false
	x.sock = nova
	x.bindEvents(nova)
	await nova.processar({ 'connection.update': { connection: 'open' } })
	await velha.processar({ 'connection.update': { qr: 'atrasado' } })
	await velha.processar({ 'connection.update': { connection: 'close' } })
	assert.equal(x.status, 'open')
	assert.equal(x.reconnectTimer, undefined)

	// A atual, quando cai, continua reconectando.
	await nova.processar({ 'connection.update': { connection: 'close' } })
	assert.equal(x.status, 'close')
	assert.ok(x.reconnectTimer)
	await s.stop()
	assert.equal(x.reconnectTimer, undefined)
})
