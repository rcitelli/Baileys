import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
	aprenderApelido, apelidosVivos, conversaNova, deveIgnorar, filtrarChaves, filtrarEventos, liberada, normalizarLiberados
} from './crivo.js'

const EU = ['5511900000000:7@s.whatsapp.net', '999:7@lid']
const ANA = '5511911111111@s.whatsapp.net'
const ANA_LID = '111@lid'
const BETO = '5511922222222@s.whatsapp.net'
const crivo = { liberados: [ANA] }
const m = (remoteJid: string, extra = {}) => ({ key: { remoteJid, id: 'x', ...extra }, message: { conversation: 'segredo' } })

test('tudo bloqueado, menos o liberado e o próprio WhatsApp', () => {
	for (const j of [BETO, '222@lid', '123-456@g.us', 'status@broadcast', '1@newsletter', '5511922222222:3@s.whatsapp.net']) {
		assert.equal(deveIgnorar(crivo, j, EU), true, j)
	}

	for (const j of [ANA, '5511911111111:4@s.whatsapp.net', '5511900000000@s.whatsapp.net', '999@lid', 's.whatsapp.net']) {
		assert.equal(deveIgnorar(crivo, j, EU), false, j)
	}

	assert.equal(deveIgnorar({ liberados: [] }, ANA, EU), true)
})

test('lista estragada vira lista vazia; grupo nunca entra', () => {
	assert.deepEqual(normalizarLiberados(undefined), [])
	assert.deepEqual(normalizarLiberados('tudo'), [])
	assert.deepEqual(normalizarLiberados([null, 3, '', '1-2@g.us', 'status@broadcast', '5511911111111:2@s.whatsapp.net']), [ANA])
})

test('conversa nova: só envelope, dos dois lados', () => {
	const r = conversaNova(crivo, { from: '222@lid', sender_pn: BETO, id: 'A', t: '100', notify: 'Beto', type: 'text' }, EU)
	assert.deepEqual(r, {
		jid: '222@lid', alt: BETO, nome: 'Beto', fromMe: false, em: 100,
		ancora: { id: 'A', fromMe: false, timestamp: 100, remoteJid: '222@lid' }
	})
	const minha = conversaNova(crivo, { from: '999:0@lid', recipient: '222@lid', peer_recipient_pn: BETO, id: 'B', t: '1', notify: 'Dono' }, EU)
	assert.equal(minha?.fromMe, true)
	assert.equal(minha?.alt, BETO)
	assert.equal(minha?.nome, undefined)
})

test('não vira conversa nova: grupo, status, eu mesmo, celular, liberado', () => {
	for (const a of [
		{ from: '1-2@g.us', participant: BETO }, { from: 'status@broadcast', participant: BETO },
		{ from: EU[0]! }, { from: EU[0]!, recipient: '5511900000000@s.whatsapp.net' }, { from: EU[1]!, category: 'peer' },
		{ from: ANA }, { from: ANA_LID, sender_pn: ANA }, { from: '0@s.whatsapp.net' }
	]) {
		assert.equal(conversaNova(crivo, { id: 'A', t: '1', ...a }, EU), undefined, JSON.stringify(a))
	}
})

test('o segundo endereço de quem foi liberado é aprendido e cai junto com ele', () => {
	const novo = aprenderApelido(crivo, ANA_LID, ANA)!
	assert.equal(deveIgnorar(novo, ANA_LID, EU), false)
	assert.equal(liberada(novo, ANA_LID), true)
	assert.equal(aprenderApelido(novo, ANA_LID, ANA), undefined)
	assert.equal(aprenderApelido(crivo, '222@lid', BETO), undefined)
	assert.equal(aprenderApelido(crivo, ANA, '1-2@g.us'), undefined)
	assert.deepEqual(apelidosVivos(novo.apelidos, [BETO]), {})
	assert.equal(liberada({ liberados: [BETO], apelidos: novo.apelidos }, ANA_LID), false)
	assert.equal(liberada({ liberados: [], apelidos: {} }, 'constructor'), false)
})

test('eventos: nada de conversa não liberada passa', () => {
	const out = filtrarEventos(crivo, {
		'connection.update': { connection: 'open' },
		'messages.upsert': { type: 'notify', messages: [m(BETO), m(ANA), m(ANA_LID, { remoteJidAlt: ANA }), m('1-2@g.us')] },
		'messages.update': [{ key: { remoteJid: BETO } }],
		'messages.delete': { jid: BETO, all: true },
		'messaging-history.set': { syncType: 6, messages: [m(BETO), m(ANA)], chats: [{ id: BETO }], contacts: [{ id: BETO }] },
		'contacts.upsert': [{ id: BETO, name: 'Beto' }],
		'chats.upsert': [{ id: BETO }],
		'groups.upsert': [{ id: '1-2@g.us' }],
		'presence.update': { id: BETO },
		call: [{ from: BETO }]
	})
	assert.deepEqual(Object.keys(out).sort(), ['connection.update', 'messages.upsert', 'messaging-history.set'])
	assert.equal((out['messages.upsert'] as { messages: unknown[] }).messages.length, 2)
	assert.ok(!JSON.stringify(out).includes(BETO))
	assert.equal(Object.keys(filtrarEventos({ liberados: [] }, { 'messages.upsert': { messages: [m(ANA)] } })).length, 0)
})

test('ligação perdida de quem está liberado também fica de fora', () => {
	const out = filtrarEventos(crivo, {
		'messages.upsert': {
			type: 'notify',
			messages: [
				{ key: { remoteJid: ANA }, messageStubType: 40 },
				{ key: { remoteJid: ANA }, message: { call: { callKey: 'x' } } }
			]
		}
	})
	assert.deepEqual(out, {})
})

test('disco: a agenda do celular não é gravada', () => {
	const out = filtrarChaves(crivo, {
		'lid-mapping': { '5511922222222': '222', '222_reverse': '5511922222222', '5511911111111': '111', '111_reverse': '5511911111111', '999_reverse': '5511900000000' },
		session: { a: 1 }
	}, EU)
	assert.deepEqual(Object.keys(out['lid-mapping']!).sort(), ['111_reverse', '5511911111111', '999_reverse'])
	assert.deepEqual(out.session, { a: 1 })
})
