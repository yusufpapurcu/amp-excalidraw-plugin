// A minimal excalidraw.com live-collaboration client: Socket.IO v4 over a raw WebSocket,
// AES-GCM end-to-end encryption with the key from the invite link, and Excalidraw's
// version/versionNonce reconciliation.

import type { El } from './scene'

const collabServer = 'wss://oss-collab.excalidraw.com/socket.io/?EIO=4&transport=websocket'
const firestoreScenes =
	'https://firestore.googleapis.com/v1/projects/excalidraw-room-persistence/databases/(default)/documents/scenes/'
// How long to wait for a peer's SCENE_INIT before falling back to the saved snapshot.
const initTimeoutMs = 5_000
// Excalidraw stops syncing deleted elements after a day.
const deletedElementTimeoutMs = 24 * 60 * 60 * 1000

export const username = 'Amp'

export interface RoomLink {
	roomId: string
	roomKey: string
}

export const parseRoomLink = (link: string): RoomLink | null => {
	const match = link.trim().match(/#room=([a-zA-Z0-9_-]+),([a-zA-Z0-9_-]{22})\s*$/)
	return match ? { roomId: match[1], roomKey: match[2] } : null
}

export type Change = 'added' | 'changed' | 'deleted'

/** Whether text mentions @amp, as a word on its own rather than inside an address like bob@amp.com. */
export const mentionsAmp = (text: string) => /(^|[^\w@])@amp\b/i.test(text)

interface Logger {
	log(...args: unknown[]): void
}

export class Room {
	readonly link: RoomLink
	elements = new Map<string, El>()
	/** Socket IDs in the room, including ours. */
	peers: string[] = []
	/** Usernames that peers broadcast with their cursor or idle state. */
	names = new Map<string, string>()
	/** Elements other people changed since the agent last looked. */
	changes = new Map<string, Change>()
	socketId: string | null = null
	/** The version of each element this client last sent, to tell its own text from others'. */
	private sentVersions = new Map<string, number>()
	connected = false
	/** Where the initial scene came from: a peer, the saved snapshot, or nothing (new room). */
	source: 'peer' | 'snapshot' | 'empty' | null = null

	private ws: WebSocket | null = null
	private key: Promise<CryptoKey>
	private closed = false
	private retryMs = 1_000
	private initTimer: ReturnType<typeof setTimeout> | undefined
	private pendingBinary: { packet: unknown[]; count: number; buffers: ArrayBuffer[] } | null = null
	private ready!: Promise<void>
	private resolveReady!: () => void
	private hasConnectedBefore = false
	/** Whether this connection has its scene, from a peer or the snapshot. */
	private sceneLoaded = false

	constructor(
		link: RoomLink,
		private logger: Logger,
		/** Called after other people change elements. */
		private onRemoteChange: () => void = () => {},
	) {
		this.link = link
		this.key = crypto.subtle.importKey(
			'jwk',
			{ alg: 'A128GCM', ext: true, k: link.roomKey, key_ops: ['encrypt', 'decrypt'], kty: 'oct' },
			{ name: 'AES-GCM', length: 128 },
			false,
			['encrypt', 'decrypt'],
		)
		this.resetReady()
		this.open()
	}

	/** Resolves once the room's scene has loaded, or rejects after the timeout. */
	async waitReady(timeoutMs = 15_000): Promise<void> {
		let timer: ReturnType<typeof setTimeout> | undefined
		try {
			await Promise.race([
				this.ready,
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => reject(new Error('Timed out connecting to the Excalidraw room.')), timeoutMs)
				}),
			])
		} finally {
			clearTimeout(timer)
		}
	}

	close(): void {
		this.closed = true
		clearTimeout(this.initTimer)
		this.ws?.close()
		this.ws = null
		this.connected = false
	}

	/** Other people in the room, by name when they have broadcast one. */
	collaborators(): string[] {
		return this.peers.filter((id) => id !== this.socketId).map((id) => this.names.get(id) ?? 'anonymous')
	}

	/** Sends elements this client changed to everyone in the room. */
	async broadcast(elements: El[]): Promise<void> {
		if (elements.length === 0) return
		for (const element of elements) this.sentVersions.set(element.id, element.version)
		await this.send('server-broadcast', { type: 'SCENE_UPDATE', payload: { elements } })
	}

	/** Text elements that mention @amp, in versions someone else wrote. */
	mentions(): El[] {
		return [...this.elements.values()].filter(
			(e) =>
				e.type === 'text' &&
				!e.isDeleted &&
				mentionsAmp(e.originalText ?? e.text ?? '') &&
				this.sentVersions.get(e.id) !== e.version,
		)
	}

	/** Shows Amp's cursor, and its selection, at a scene point. */
	async pointAt(x: number, y: number, selectedIds: string[]): Promise<void> {
		if (!this.socketId) return
		await this.send('server-volatile-broadcast', {
			type: 'MOUSE_LOCATION',
			payload: {
				socketId: this.socketId,
				pointer: { x, y, tool: 'pointer' },
				button: 'up',
				selectedElementIds: Object.fromEntries(selectedIds.map((id) => [id, true])),
				username,
			},
		})
	}

	private resetReady(): void {
		this.ready = new Promise((resolve) => {
			this.resolveReady = resolve
		})
		// A failed connection rejects through waitReady's timeout, not here.
		this.ready.catch(() => {})
	}

	private markReady(source: 'peer' | 'snapshot' | 'empty'): void {
		clearTimeout(this.initTimer)
		this.source ??= source
		this.resolveReady()
	}

	private open(): void {
		if (this.closed) return
		this.sceneLoaded = false
		const ws = new WebSocket(collabServer, { headers: { Origin: 'https://excalidraw.com' } } as never)
		ws.binaryType = 'arraybuffer'
		this.ws = ws
		ws.onmessage = (event) => {
			try {
				this.onFrame(event.data as string | ArrayBuffer)
			} catch (error) {
				this.logger.log('excalidraw: bad frame', error)
			}
		}
		ws.onclose = () => {
			if (this.ws !== ws) return
			this.connected = false
			this.socketId = null
			this.peers = []
			if (this.closed) return
			this.logger.log(`excalidraw: disconnected, retrying in ${this.retryMs}ms`)
			setTimeout(() => this.open(), this.retryMs)
			this.retryMs = Math.min(this.retryMs * 2, 30_000)
		}
		ws.onerror = () => {
			// onclose follows and schedules the retry.
		}
	}

	private onFrame(data: string | ArrayBuffer): void {
		if (typeof data !== 'string') {
			const pending = this.pendingBinary
			if (!pending) return
			pending.buffers.push(data)
			if (pending.buffers.length === pending.count) {
				this.pendingBinary = null
				this.onEvent(fillPlaceholders(pending.packet, pending.buffers) as unknown[])
			}
			return
		}
		const engineType = data[0]
		if (engineType === '0') {
			this.ws?.send('40')
		} else if (engineType === '2') {
			this.ws?.send('3')
		} else if (engineType === '4') {
			this.onSocketPacket(data.slice(1))
		}
	}

	private onSocketPacket(packet: string): void {
		const type = packet[0]
		if (type === '0') {
			this.socketId = (JSON.parse(packet.slice(1)) as { sid: string }).sid
			this.connected = true
			this.retryMs = 1_000
			return
		}
		if (type === '2') {
			this.onEvent(JSON.parse(packet.slice(packet.indexOf('['))))
		} else if (type === '5') {
			const dash = packet.indexOf('-')
			this.pendingBinary = {
				count: Number(packet.slice(1, dash)),
				packet: JSON.parse(packet.slice(packet.indexOf('['))),
				buffers: [],
			}
		}
	}

	private onEvent([name, ...args]: unknown[]): void {
		switch (name) {
			case 'init-room':
				void this.emit(['join-room', this.link.roomId])
				break
			case 'first-in-room':
				void this.loadSnapshot()
				break
			case 'new-user':
				// Until our scene loads, an empty SCENE_INIT would wipe the newcomer's canvas.
				if (!this.sceneLoaded) break
				void this.send('server-broadcast', { type: 'SCENE_INIT', payload: { elements: this.syncable() } })
				break
			case 'room-user-change':
				this.peers = args[0] as string[]
				break
			case 'client-broadcast':
				void this.onBroadcast(args[0] as ArrayBuffer, args[1] as ArrayBuffer)
				break
		}
		if (name === 'init-room') {
			// Peers answer our join with SCENE_INIT; if none does, use the saved snapshot.
			clearTimeout(this.initTimer)
			this.initTimer = setTimeout(() => void this.loadSnapshot(), initTimeoutMs)
		}
	}

	private async onBroadcast(encrypted: ArrayBuffer, iv: ArrayBuffer): Promise<void> {
		const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, await this.key, encrypted)
		const message = JSON.parse(new TextDecoder().decode(plain)) as {
			type: string
			payload: { elements?: El[]; socketId?: string; username?: string }
		}
		switch (message.type) {
			case 'SCENE_INIT':
			case 'SCENE_UPDATE':
				// The first SCENE_INIT is the scene we joined, not someone's edit.
				const initial = message.type === 'SCENE_INIT' && !this.sceneLoaded && !this.hasConnectedBefore
				this.merge(message.payload.elements ?? [], !initial)
				if (message.type === 'SCENE_INIT') this.afterInit('peer')
				if (!initial && this.changes.size > 0) this.onRemoteChange()
				break
			case 'MOUSE_LOCATION':
			case 'IDLE_STATUS':
				if (message.payload.socketId && message.payload.username) {
					this.names.set(message.payload.socketId, message.payload.username)
				}
				break
		}
	}

	private async loadSnapshot(): Promise<void> {
		clearTimeout(this.initTimer)
		if (this.sceneLoaded) return
		// After a reconnect our copy is already current; peers or the snapshot add nothing new.
		if (this.hasConnectedBefore) return this.afterInit(this.source ?? 'empty')
		try {
			const response = await fetch(firestoreScenes + this.link.roomId)
			if (response.status === 404) return this.afterInit('empty')
			if (!response.ok) throw new Error(`Firestore returned ${response.status}`)
			const doc = (await response.json()) as {
				fields: { iv: { bytesValue: string }; ciphertext: { bytesValue: string } }
			}
			const plain = await crypto.subtle.decrypt(
				{ name: 'AES-GCM', iv: Buffer.from(doc.fields.iv.bytesValue, 'base64') },
				await this.key,
				Buffer.from(doc.fields.ciphertext.bytesValue, 'base64'),
			)
			this.merge(JSON.parse(new TextDecoder().decode(plain)) as El[], false)
			this.afterInit('snapshot')
		} catch (error) {
			this.logger.log('excalidraw: could not load the saved scene', error)
			this.afterInit('empty')
		}
	}

	private afterInit(source: 'peer' | 'snapshot' | 'empty'): void {
		if (this.sceneLoaded) return
		this.sceneLoaded = true
		const reconnect = this.hasConnectedBefore
		this.hasConnectedBefore = true
		this.markReady(source)
		// After a reconnect, push whatever the agent drew while offline; peers keep the newer versions.
		if (reconnect) void this.broadcast(this.syncable())
	}

	/** Applies remote elements, keeping whichever copy Excalidraw would keep. */
	private merge(remote: El[], trackChanges: boolean): void {
		for (const element of remote) {
			const local = this.elements.get(element.id)
			if (
				local &&
				(local.version > element.version ||
					(local.version === element.version && local.versionNonce <= element.versionNonce))
			) {
				continue
			}
			this.elements.set(element.id, element)
			if (!trackChanges) continue
			// A label's edits count as edits of the shape it sits in.
			if (element.containerId) {
				this.track(element.containerId, 'changed')
				continue
			}
			if (element.isDeleted) {
				if (local && !local.isDeleted) this.track(element.id, 'deleted')
			} else {
				this.track(element.id, local && !local.isDeleted ? 'changed' : 'added')
			}
		}
	}

	private track(id: string, change: Change): void {
		const previous = this.changes.get(id)
		if (previous === 'added' && change === 'changed') return
		if (previous === 'added' && change === 'deleted') {
			this.changes.delete(id)
			return
		}
		this.changes.set(id, change)
	}

	private syncable(): El[] {
		const cutoff = Date.now() - deletedElementTimeoutMs
		return [...this.elements.values()].filter((element) => !element.isDeleted || element.updated > cutoff)
	}

	private async send(event: string, data: unknown): Promise<void> {
		const iv = crypto.getRandomValues(new Uint8Array(12))
		const encrypted = await crypto.subtle.encrypt(
			{ name: 'AES-GCM', iv },
			await this.key,
			new TextEncoder().encode(JSON.stringify(data)),
		)
		await this.emit([event, this.link.roomId, encrypted, iv])
	}

	/** Emits a Socket.IO event, sending ArrayBuffer and Uint8Array arguments as binary attachments. */
	private async emit(args: unknown[]): Promise<void> {
		const ws = this.ws
		if (!ws || ws.readyState !== WebSocket.OPEN || !this.connected) return
		const buffers: (ArrayBuffer | Uint8Array)[] = []
		const packet = args.map((arg) => {
			if (arg instanceof ArrayBuffer || arg instanceof Uint8Array) {
				buffers.push(arg)
				return { _placeholder: true, num: buffers.length - 1 }
			}
			return arg
		})
		if (buffers.length === 0) {
			ws.send('42' + JSON.stringify(packet))
			return
		}
		ws.send(`45${buffers.length}-` + JSON.stringify(packet))
		for (const buffer of buffers) ws.send(buffer)
	}
}

const fillPlaceholders = (value: unknown, buffers: ArrayBuffer[]): unknown => {
	if (Array.isArray(value)) return value.map((item) => fillPlaceholders(item, buffers))
	if (value && typeof value === 'object') {
		const record = value as Record<string, unknown>
		if (record._placeholder === true && typeof record.num === 'number') return buffers[record.num]
		return Object.fromEntries(Object.entries(record).map(([k, v]) => [k, fillPlaceholders(v, buffers)]))
	}
	return value
}
