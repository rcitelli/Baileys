import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Logger } from '../logger.js'
import { registroMudo } from './diagnostico.js'

test('o registro da biblioteca sai sem número, nome nem texto', () => {
	const saiu: unknown[] = []
	const fim = (...a: unknown[]) => saiu.push(a)
	const log = registroMudo({ warn: fim, error: fim } as unknown as Logger, 'dono').child({ jid: '5511933333333' })
	const err = Object.assign(new Error('TextoSecreto de 5511933333333@s.whatsapp.net'), { code: 'NO_SESSION' })
	log.error({ err, key: { remoteJid: '777@lid' }, author: '777@lid', messageType: 'pkmsg' }, 'failed to decrypt message')
	log.warn('Invalid LID-PN mapping: 777@lid, 5511933333333: lidUser = "NomeSecreto"')
	log.info({ err }, 'TextoSecreto')
	const tudo = JSON.stringify(saiu)
	assert.equal(saiu.length, 2)
	for (const x of ['Secreto', '777', '55119']) assert.ok(!tudo.includes(x), x)
	assert.match(tudo, /failed to decrypt message/)
	assert.match(tudo, /NO_SESSION/)
	assert.match(tudo, /pkmsg/)
})
