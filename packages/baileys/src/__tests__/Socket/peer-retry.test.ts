import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import { type BinaryNode, decodeBinaryNode } from '../../WABinary'

const sent: BinaryNode[] = []

class FakeSocketClient extends AbstractSocketClient {
	get isOpen() {
		return true
	}
	get isClosed() {
		return false
	}
	get isClosing() {
		return false
	}
	get isConnecting() {
		return false
	}
	connect() {}
	close() {}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		if (typeof data === 'string') {
			cb?.()
		} else {
			void decodeBinaryNode(Buffer.from(data))
				.then(node => {
					sent.push(node)
					cb?.()
				})
				.catch(error => cb?.(error))
		}

		return true
	}
}

jest.unstable_mockModule('../../Utils/noise-handler', () => ({
	verifyNoiseCertificateChain: () => {},
	makeNoiseHandler: () => ({ encodeFrame: (data: Uint8Array) => data })
}))
jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { unixTimestampSeconds } = await import('../../Utils')
const { makeSession } = await import('../TestUtils/session')

const ME_PN = '15550000001:1@s.whatsapp.net'
const ME_LID = '100000000000001:1@lid'

describe('peer messages from our own phone that do not decrypt', () => {
	it('are asked again with fresh keys, and never confirmed as read', async () => {
		const { state, clear } = await makeSession()
		state.creds.me = { id: ME_PN, lid: ME_LID, name: 'Test User' }
		state.creds.account = {
			details: Buffer.from('device'),
			accountSignatureKey: Buffer.alloc(32, 1),
			accountSignature: Buffer.alloc(64, 2),
			deviceSignature: Buffer.alloc(64, 3)
		}
		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger: DEFAULT_CONNECTION_CONFIG.logger.child({}),
			auth: state,
			markOnlineOnConnect: false
		})
		const upserted: Array<string | null | undefined> = []
		sock.ev.on('messages.upsert', ({ messages }) => upserted.push(...messages.map(m => m.key.id)))
		try {
			const [handle] = sock.ws.listeners('CB:message')
			if (!handle) throw new Error('Missing message handler')
			await handle({
				tag: 'message',
				attrs: { id: 'peer-1', from: ME_LID, type: 'text', category: 'peer', t: String(unixTimestampSeconds()) },
				content: [{ tag: 'enc', attrs: { type: 'msg', v: '2' }, content: Buffer.from('not our session') }]
			})

			const receipts = sent.filter(node => node.tag === 'receipt' && node.attrs.id === 'peer-1')
			expect(receipts.map(node => node.attrs.type)).toEqual(['retry'])
			const tags = (receipts[0]!.content as BinaryNode[]).map(node => node.tag)
			expect(tags).toContain('keys')
			expect(upserted).toEqual(['peer-1'])
		} finally {
			await sock.end(undefined)
			await clear()
		}
	})
})
