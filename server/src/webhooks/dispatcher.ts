import { setTimeout as sleep } from 'node:timers/promises'
import { config } from '../config.js'
import { logger } from '../logger.js'
import type { WebhookEvent } from '../types.js'
import { EVENTOS_DURAVEIS, guardar, iniciarDrenador } from './fila.js'

export interface WebhookPayload {
	sessionId: string
	event: WebhookEvent
	timestamp: string
	data: unknown
}

/**
 * Delivers an event to a session's webhook URL with exponential-backoff retries.
 * WhatsApp payloads carry Buffers; JSON.stringify serialises them as { type: 'Buffer', data: [...] }
 * which is fine for downstream consumers that expect standard Node Buffer JSON.
 */
/** Uma tentativa de entrega (sem retentativa). */
const enviarUmaVez = async (url: string, body: string, event: string, session: string): Promise<boolean> => {
	const controller = new AbortController()
	const timer = setTimeout(() => controller.abort(), config.webhook.timeoutMs)
	try {
		const res = await fetch(url, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'X-Webhook-Event': event,
				'X-Webhook-Session': session,
				...(config.webhook.secret ? { 'X-Webhook-Secret': config.webhook.secret } : {})
			},
			body,
			signal: controller.signal
		})
		return res.ok
	} catch {
		return false
	} finally {
		clearTimeout(timer)
	}
}

/** Drenador da fila em disco: liga junto com o módulo (o servidor importa o dispatcher). */
iniciarDrenador(enviarUmaVez)

export const dispatchWebhook = async (url: string, payload: WebhookPayload): Promise<boolean> => {
	const body = JSON.stringify(payload, (_key, value) =>
		typeof value === 'bigint' ? value.toString() : value
	)

	for (let attempt = 0; attempt <= config.webhook.maxRetries; attempt++) {
		const controller = new AbortController()
		const timer = setTimeout(() => controller.abort(), config.webhook.timeoutMs)

		try {
			const res = await fetch(url, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'X-Webhook-Event': payload.event,
					'X-Webhook-Session': payload.sessionId,
					...(config.webhook.secret ? { 'X-Webhook-Secret': config.webhook.secret } : {})
				},
				body,
				signal: controller.signal
			})

			if (res.ok) {
				return true
			}

			logger.warn(
				{ url: url.split('?')[0], status: res.status, event: payload.event, session: payload.sessionId, attempt },
				'webhook delivery returned non-2xx'
			)
		} catch (error) {
			logger.warn(
				{ url: url.split('?')[0], event: payload.event, session: payload.sessionId, attempt, err: (error as Error).message },
				'webhook delivery failed'
			)
		} finally {
			clearTimeout(timer)
		}

		if (attempt < config.webhook.maxRetries) {
			await sleep(config.webhook.retryBaseDelayMs * 2 ** attempt)
		}
	}

	logger.error(
		{ url: url.split('?')[0], event: payload.event, session: payload.sessionId },
		'webhook delivery exhausted all retries'
	)
	if (EVENTOS_DURAVEIS.has(payload.event)) {
		await guardar({ url, body, event: payload.event, session: payload.sessionId })
	}
	return false
}
