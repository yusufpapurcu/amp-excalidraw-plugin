// Builds, edits, and describes Excalidraw elements in the shape excalidraw.com stores and syncs.

export interface Binding {
	elementId: string
	fixedPoint: [number, number]
	mode: 'inside' | 'orbit' | 'skip'
}

export interface El {
	id: string
	type: string
	x: number
	y: number
	width: number
	height: number
	angle: number
	strokeColor: string
	backgroundColor: string
	fillStyle: string
	strokeWidth: number
	strokeStyle: string
	roughness: number
	opacity: number
	groupIds: string[]
	frameId: string | null
	index: string | null
	roundness: { type: number; value?: number } | null
	seed: number
	version: number
	versionNonce: number
	isDeleted: boolean
	boundElements: { type: string; id: string }[] | null
	updated: number
	link: string | null
	locked: boolean
	text?: string
	originalText?: string
	fontSize?: number
	fontFamily?: number
	textAlign?: string
	verticalAlign?: string
	containerId?: string | null
	lineHeight?: number
	points?: [number, number][]
	startBinding?: Binding | null
	endBinding?: Binding | null
	startArrowhead?: string | null
	endArrowhead?: string | null
	name?: string | null
	[key: string]: unknown
}

export type Elements = Map<string, El>

export interface DrawSpec {
	type: 'rectangle' | 'ellipse' | 'diamond' | 'text' | 'arrow' | 'line'
	ref?: string
	x?: number
	y?: number
	width?: number
	height?: number
	text?: string
	label?: string
	from?: string
	to?: string
	points?: [number, number][]
	strokeColor?: string
	backgroundColor?: string
	fillStyle?: string
	strokeStyle?: string
	strokeWidth?: number
	fontSize?: number
	roughness?: number
	startArrowhead?: string | null
	endArrowhead?: string | null
}

export interface EditSpec {
	id: string
	delete?: boolean
	x?: number
	y?: number
	width?: number
	height?: number
	text?: string
	label?: string
	strokeColor?: string
	backgroundColor?: string
	fillStyle?: string
	strokeStyle?: string
	strokeWidth?: number
	fontSize?: number
}

const shapeTypes = new Set(['rectangle', 'ellipse', 'diamond'])
const defaultSize: Record<string, [number, number]> = {
	rectangle: [160, 80],
	ellipse: [140, 90],
	diamond: [160, 110],
}
const fontFamily = 5 // Excalifont, Excalidraw's default hand-drawn font
const lineHeight = 1.25
const labelPadding = 5
const arrowGap = 6
// Excalifont averages a little over half an em per character.
const charWidth = 0.55

const randomInt = () => Math.floor(Math.random() * 2 ** 31)

const idAlphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_-'
const newId = () => [...crypto.getRandomValues(new Uint8Array(21))].map((b) => idAlphabet[b & 63]).join('')

// Fractional indices order the elements; Excalidraw compares them as plain strings.
const digits = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
const integerLength = (head: string) => {
	if (head >= 'a' && head <= 'z') return head.charCodeAt(0) - 97 + 2
	if (head >= 'A' && head <= 'Z') return 90 - head.charCodeAt(0) + 2
	throw new Error(`invalid fractional index head ${head}`)
}
const incrementInteger = (x: string): string => {
	const [head, ...digs] = x.split('')
	for (let i = digs.length - 1; i >= 0; i--) {
		const d = digits.indexOf(digs[i]) + 1
		if (d < digits.length) {
			digs[i] = digits[d]
			return head + digs.join('')
		}
		digs[i] = '0'
	}
	if (head === 'Z') return 'a0'
	if (head === 'z') throw new Error('fractional index overflow')
	const next = String.fromCharCode(head.charCodeAt(0) + 1)
	if (next > 'a') digs.push('0')
	else digs.pop()
	return next + digs.join('')
}
const indexAfter = (key: string | null) => (key ? incrementInteger(key.slice(0, integerLength(key[0]))) : 'a0')

const lastIndex = (elements: Elements) => {
	let max: string | null = null
	for (const element of elements.values()) {
		if (element.index && (max === null || element.index > max)) max = element.index
	}
	return max
}

/** Returns a copy of the element with the changes applied and a new version, as Excalidraw's mutateElement does. */
const bump = (element: El, changes: Partial<El>): El => ({
	...element,
	...changes,
	version: element.version + 1,
	versionNonce: randomInt(),
	updated: Date.now(),
})

const base = (type: string, index: string, props: Partial<El>): El => ({
	id: newId(),
	type,
	x: 0,
	y: 0,
	width: 0,
	height: 0,
	angle: 0,
	strokeColor: '#1e1e1e',
	backgroundColor: 'transparent',
	fillStyle: 'solid',
	strokeWidth: 2,
	strokeStyle: 'solid',
	roughness: 1,
	opacity: 100,
	groupIds: [],
	frameId: null,
	index,
	roundness: null,
	seed: randomInt(),
	version: 1,
	versionNonce: randomInt(),
	isDeleted: false,
	boundElements: [],
	updated: Date.now(),
	link: null,
	locked: false,
	...props,
})

const textSize = (text: string, fontSize: number) => {
	const lines = text.split('\n')
	return {
		width: Math.max(...lines.map((line) => line.length)) * fontSize * charWidth,
		height: lines.length * fontSize * lineHeight,
	}
}

const wrap = (text: string, maxWidth: number, fontSize: number) => {
	const perLine = Math.max(1, Math.floor(maxWidth / (fontSize * charWidth)))
	return text
		.split('\n')
		.map((paragraph) => {
			const lines: string[] = []
			let line = ''
			for (const word of paragraph.split(' ')) {
				if (line && (line + ' ' + word).length > perLine) {
					lines.push(line)
					line = word
				} else {
					line = line ? line + ' ' + word : word
				}
			}
			lines.push(line)
			return lines.join('\n')
		})
		.join('\n')
}

const center = (element: El): [number, number] => [element.x + element.width / 2, element.y + element.height / 2]

const labelMaxWidth = (container: El) => {
	if (container.type === 'ellipse') return Math.round((container.width / 2) * Math.SQRT2) - labelPadding * 2
	if (container.type === 'diamond') return Math.round(container.width / 2) - labelPadding * 2
	if (container.type === 'arrow') return 220
	return container.width - labelPadding * 2
}

const arrowMidpoint = (arrow: El): [number, number] => {
	const points = arrow.points ?? [[0, 0]]
	const [px, py] = points[Math.floor((points.length - 1) / 2)]
	const [qx, qy] = points[Math.ceil((points.length - 1) / 2)]
	return [arrow.x + (px + qx) / 2, arrow.y + (py + qy) / 2]
}

/** Wraps and centers a bound label in its container, growing a shape that is too short for it. */
const layoutLabel = (container: El, label: El): { container: El; label: El } => {
	const fontSize = label.fontSize ?? 20
	const text = wrap(label.originalText ?? label.text ?? '', labelMaxWidth(container), fontSize)
	const size = textSize(text, fontSize)
	if (shapeTypes.has(container.type)) {
		const factor = container.type === 'rectangle' ? 1 : 2
		const needed = size.height * factor + labelPadding * 2
		if (container.height < needed) container = bump(container, { height: needed })
	}
	const [cx, cy] = container.type === 'arrow' ? arrowMidpoint(container) : center(container)
	return { container, label: { ...label, text, ...size, x: cx - size.width / 2, y: cy - size.height / 2 } }
}

/** Where the ray from the shape's center toward a point leaves its outline, plus a gap. */
const outlinePoint = (shape: El, toward: [number, number], gap: number): [number, number] => {
	const [cx, cy] = center(shape)
	const dx = toward[0] - cx
	const dy = toward[1] - cy
	const length = Math.hypot(dx, dy)
	if (length === 0) return [cx, cy]
	const a = shape.width / 2
	const b = shape.height / 2
	let t: number
	if (shape.type === 'ellipse') t = 1 / Math.sqrt((dx / a) ** 2 + (dy / b) ** 2)
	else if (shape.type === 'diamond') t = 1 / (Math.abs(dx) / a + Math.abs(dy) / b)
	else t = Math.min(dx === 0 ? Infinity : a / Math.abs(dx), dy === 0 ? Infinity : b / Math.abs(dy))
	const reach = t * length + gap
	return [cx + (dx / length) * reach, cy + (dy / length) * reach]
}

/** Straightens a bound arrow between the outlines of the shapes it connects. */
const routeArrow = (arrow: El, elements: Elements): El => {
	const points = arrow.points ?? [
		[0, 0],
		[arrow.width, arrow.height],
	]
	const startShape = arrow.startBinding ? elements.get(arrow.startBinding.elementId) : undefined
	const endShape = arrow.endBinding ? elements.get(arrow.endBinding.elementId) : undefined
	if (!startShape && !endShape) return arrow
	const last = points[points.length - 1]
	let start: [number, number] = [arrow.x, arrow.y]
	let end: [number, number] = [arrow.x + last[0], arrow.y + last[1]]
	const startAim = startShape ? center(startShape) : start
	const endAim = endShape ? center(endShape) : end
	if (startShape) start = outlinePoint(startShape, endAim, arrowGap)
	if (endShape) end = outlinePoint(endShape, startAim, arrowGap)
	const dx = end[0] - start[0]
	const dy = end[1] - start[1]
	return { ...arrow, x: start[0], y: start[1], points: [[0, 0], [dx, dy]], width: Math.abs(dx), height: Math.abs(dy) }
}

const addBound = (element: El, type: string, id: string): El =>
	bump(element, { boundElements: [...(element.boundElements ?? []).filter((b) => b.id !== id), { type, id }] })

const boundLabel = (elements: Elements, container: El) => {
	const ref = container.boundElements?.find((b) => b.type === 'text')
	const label = ref ? elements.get(ref.id) : undefined
	return label && !label.isDeleted ? label : undefined
}

const style = (spec: DrawSpec | EditSpec): Partial<El> => {
	const props: Partial<El> = {}
	for (const key of ['strokeColor', 'backgroundColor', 'fillStyle', 'strokeStyle', 'strokeWidth', 'roughness'] as const) {
		if (key in spec && spec[key as keyof typeof spec] !== undefined) {
			;(props as Record<string, unknown>)[key] = spec[key as keyof typeof spec]
		}
	}
	return props
}

const sceneBounds = (elements: Iterable<El>) => {
	let minX = Infinity
	let minY = Infinity
	let maxX = -Infinity
	let maxY = -Infinity
	for (const element of elements) {
		if (element.isDeleted) continue
		const xs = [element.x, element.x + element.width]
		const ys = [element.y, element.y + element.height]
		if (element.points) {
			for (const [px, py] of element.points) {
				xs.push(element.x + px)
				ys.push(element.y + py)
			}
		}
		minX = Math.min(minX, ...xs)
		minY = Math.min(minY, ...ys)
		maxX = Math.max(maxX, ...xs)
		maxY = Math.max(maxY, ...ys)
	}
	return minX === Infinity ? null : { minX, minY, maxX, maxY }
}

export { sceneBounds }

/**
 * Adds new elements to the scene. Returns every element created or changed, to broadcast, and the
 * IDs of the new top-level elements.
 */
export const addElements = (
	elements: Elements,
	specs: DrawSpec[],
): { changed: El[]; created: { ref?: string; id: string; type: string }[]; warnings: string[] } => {
	const scratch: Elements = new Map(elements)
	const changed = new Map<string, El>()
	const put = (element: El) => {
		scratch.set(element.id, element)
		changed.set(element.id, element)
	}
	const refs = new Map<string, string>()
	const created: { ref?: string; id: string; type: string }[] = []
	const warnings: string[] = []
	let index = lastIndex(elements)
	const next = () => (index = indexAfter(index))
	const bounds = sceneBounds(elements.values())
	let autoX = bounds ? bounds.maxX + 80 : 0
	const autoY = bounds ? bounds.minY : 0

	const resolve = (key: string | undefined) => {
		if (!key) return undefined
		const element = scratch.get(refs.get(key) ?? key)
		if (!element || element.isDeleted) throw new Error(`No element with id or ref "${key}".`)
		return element
	}

	const attachLabel = (container: El, text: string, fontSize: number | undefined) => {
		const label = base('text', next(), {
			text,
			originalText: text,
			fontSize: fontSize ?? (container.type === 'arrow' ? 16 : 20),
			fontFamily,
			textAlign: 'center',
			verticalAlign: 'middle',
			containerId: container.id,
			lineHeight,
			autoResize: true,
			strokeColor: container.strokeColor,
			boundElements: null,
		})
		const laidOut = layoutLabel(addBound(container, 'text', label.id), label)
		put(laidOut.container)
		put(laidOut.label)
		if (container.type === 'arrow') {
			const [dx, dy] = container.points?.[container.points.length - 1] ?? [0, 0]
			if (Math.hypot(dx, dy) < laidOut.label.width + 40) {
				warnings.push(`Arrow ${container.id} is ${Math.round(Math.hypot(dx, dy))}px long, so its label "${text}" hides it. Move the shapes it connects at least ${Math.round(laidOut.label.width + 80)}px apart.`)
			}
		}
	}

	for (const spec of specs) {
		let element: El
		if (shapeTypes.has(spec.type)) {
			const [w, h] = defaultSize[spec.type]
			const width = spec.width ?? w
			const height = spec.height ?? h
			const x = spec.x ?? autoX
			const y = spec.y ?? autoY
			if (spec.x === undefined) autoX = x + width + 40
			element = base(spec.type, next(), {
				x,
				y,
				width,
				height,
				roundness: spec.type === 'rectangle' ? { type: 3 } : spec.type === 'diamond' ? { type: 2 } : null,
				...style(spec),
			})
			put(element)
			if (spec.label) attachLabel(element, spec.label, spec.fontSize)
		} else if (spec.type === 'text') {
			const text = spec.text ?? spec.label ?? ''
			if (!text) throw new Error('A text element needs text.')
			const fontSize = spec.fontSize ?? 20
			const size = textSize(text, fontSize)
			const x = spec.x ?? autoX
			if (spec.x === undefined) autoX = x + size.width + 40
			element = base('text', next(), {
				x,
				y: spec.y ?? autoY,
				...size,
				text,
				originalText: text,
				fontSize,
				fontFamily,
				textAlign: 'left',
				verticalAlign: 'top',
				containerId: null,
				lineHeight,
				autoResize: true,
				boundElements: null,
				...style(spec),
			})
			put(element)
		} else if (spec.type === 'arrow' || spec.type === 'line') {
			const fromShape = spec.type === 'arrow' ? resolve(spec.from) : undefined
			const toShape = spec.type === 'arrow' ? resolve(spec.to) : undefined
			const absolute = spec.points ?? []
			if (absolute.length < 2 && !(fromShape && toShape)) {
				throw new Error(`A ${spec.type} needs from and to, or at least two points.`)
			}
			const [ox, oy] = absolute[0] ?? [0, 0]
			const points = absolute.length >= 2 ? absolute.map(([px, py]) => [px - ox, py - oy] as [number, number]) : [[0, 0], [1, 1]] as [number, number][]
			element = base(spec.type, next(), {
				x: ox,
				y: oy,
				width: Math.max(...points.map((p) => p[0])) - Math.min(...points.map((p) => p[0])),
				height: Math.max(...points.map((p) => p[1])) - Math.min(...points.map((p) => p[1])),
				points,
				roundness: { type: 2 },
				startBinding: fromShape ? { elementId: fromShape.id, fixedPoint: [0.5001, 0.5001], mode: 'orbit' } : null,
				endBinding: toShape ? { elementId: toShape.id, fixedPoint: [0.5001, 0.5001], mode: 'orbit' } : null,
				startArrowhead: spec.startArrowhead ?? null,
				endArrowhead: spec.type === 'arrow' ? (spec.endArrowhead === undefined ? 'arrow' : spec.endArrowhead) : null,
				lastCommittedPoint: null,
				elbowed: false,
				...(spec.type === 'line' ? { polygon: false } : {}),
				...style(spec),
			})
			if (fromShape || toShape) element = routeArrow(element, scratch)
			put(element)
			if (fromShape) put(addBound(scratch.get(fromShape.id)!, 'arrow', element.id))
			if (toShape) put(addBound(scratch.get(toShape.id)!, 'arrow', element.id))
			if (spec.label) attachLabel(scratch.get(element.id)!, spec.label, spec.fontSize)
		} else {
			throw new Error(`Unsupported element type "${spec.type}".`)
		}
		if (spec.ref) refs.set(spec.ref, element.id)
		created.push({ ref: spec.ref, id: element.id, type: element.type })
	}
	for (const element of changed.values()) elements.set(element.id, element)
	return { changed: [...changed.values()], created, warnings }
}

/** Changes or deletes elements by ID. Returns every element changed, to broadcast. */
export const editElements = (elements: Elements, edits: EditSpec[]): El[] => {
	const changed = new Map<string, El>()
	const put = (element: El) => {
		elements.set(element.id, element)
		changed.set(element.id, element)
	}
	let index = lastIndex(elements)

	for (const edit of edits) {
		const element = elements.get(edit.id)
		if (!element || element.isDeleted) throw new Error(`No element with id "${edit.id}".`)

		if (edit.delete) {
			put(bump(element, { isDeleted: true }))
			for (const bound of element.boundElements ?? []) {
				const other = elements.get(bound.id)
				if (!other || other.isDeleted) continue
				if (bound.type === 'text') put(bump(other, { isDeleted: true }))
				else {
					put(
						bump(other, {
							startBinding: other.startBinding?.elementId === element.id ? null : other.startBinding,
							endBinding: other.endBinding?.elementId === element.id ? null : other.endBinding,
						}),
					)
				}
			}
			for (const key of ['startBinding', 'endBinding'] as const) {
				const target = element[key] ? elements.get(element[key]!.elementId) : undefined
				if (target) put(bump(target, { boundElements: (target.boundElements ?? []).filter((b) => b.id !== element.id) }))
			}
			continue
		}

		const props: Partial<El> = { ...style(edit) }
		for (const key of ['x', 'y', 'width', 'height'] as const) {
			if (edit[key] !== undefined) props[key] = edit[key]
		}
		if (element.type === 'text' && (edit.text ?? edit.label) !== undefined) {
			const text = (edit.text ?? edit.label)!
			props.originalText = text
			props.text = text
			if (!element.containerId) Object.assign(props, textSize(text, edit.fontSize ?? element.fontSize ?? 20))
		}
		if (element.type === 'text' && edit.fontSize !== undefined) props.fontSize = edit.fontSize
		const next = bump(element, props)
		put(next)
		const geometryChanged = ['x', 'y', 'width', 'height'].some((k) => k in props)
		// Bumps a label that layout moved but that this edit has not bumped yet.
		const fresh = (label: El) => (label.version === elements.get(label.id)?.version ? bump(label, {}) : label)

		if (next.type === 'text') {
			// An edited label is wrapped and centered in its container again.
			const container = next.containerId ? elements.get(next.containerId) : undefined
			if (container && !container.isDeleted) {
				const laidOut = layoutLabel(container, next)
				put(laidOut.container)
				put(laidOut.label)
			}
			continue
		}

		let label = boundLabel(elements, next)
		const newLabel = edit.label ?? edit.text
		if (newLabel !== undefined) {
			if (label) {
				label = bump(label, { text: newLabel, originalText: newLabel, ...(edit.fontSize ? { fontSize: edit.fontSize } : {}) })
			} else if (newLabel) {
				index = indexAfter(index)
				label = base('text', index, {
					text: newLabel,
					originalText: newLabel,
					fontSize: edit.fontSize ?? (next.type === 'arrow' ? 16 : 20),
					fontFamily,
					textAlign: 'center',
					verticalAlign: 'middle',
					containerId: next.id,
					lineHeight,
					autoResize: true,
					strokeColor: next.strokeColor,
					boundElements: null,
				})
				put(addBound(next, 'text', label.id))
			}
		}
		if (label && (newLabel !== undefined || geometryChanged)) {
			const laidOut = layoutLabel(elements.get(next.id)!, label)
			put(laidOut.container)
			put(fresh(laidOut.label))
		}

		// Moving or resizing a shape re-routes the arrows bound to it.
		if (shapeTypes.has(next.type) && geometryChanged) {
			for (const bound of next.boundElements ?? []) {
				if (bound.type !== 'arrow') continue
				const arrow = elements.get(bound.id)
				if (!arrow || arrow.isDeleted) continue
				const routed = bump(routeArrow(arrow, elements), {})
				put(routed)
				const arrowLabel = boundLabel(elements, routed)
				if (arrowLabel) put(fresh(layoutLabel(routed, arrowLabel).label))
			}
		}
	}
	return [...changed.values()]
}

const round = (n: number) => Math.round(n)
const quote = (text: string) => JSON.stringify(text.length > 120 ? text.slice(0, 117) + '...' : text)

/** One line per visible element, for the agent. */
export const describe = (elements: Elements): string => {
	const visible = [...elements.values()].filter((e) => !e.isDeleted).sort((a, b) => ((a.index ?? '') < (b.index ?? '') ? -1 : 1))
	if (visible.length === 0) return 'The board is empty.'
	const name = (id: string | undefined) => {
		const target = id ? elements.get(id) : undefined
		if (!target || target.isDeleted) return 'nothing'
		const label = boundLabel(elements, target)?.originalText ?? target.text
		return label ? `${target.id} (${quote(label)})` : target.id
	}
	const lines: string[] = []
	for (const e of visible) {
		if (e.type === 'text' && e.containerId && elements.get(e.containerId) && !elements.get(e.containerId)!.isDeleted) continue
		const parts = [`${e.id} ${e.type}`]
		if (e.type === 'arrow' || e.type === 'line') {
			const last = e.points?.[e.points.length - 1] ?? [0, 0]
			parts.push(`(${round(e.x)},${round(e.y)}) → (${round(e.x + last[0])},${round(e.y + last[1])})`)
			if (e.startBinding || e.endBinding) parts.push(`from ${name(e.startBinding?.elementId)} to ${name(e.endBinding?.elementId)}`)
		} else {
			parts.push(`at (${round(e.x)},${round(e.y)}) size ${round(e.width)}×${round(e.height)}`)
		}
		const label = e.type === 'text' ? e.originalText ?? e.text : boundLabel(elements, e)?.originalText
		if (label) parts.push(e.type === 'text' ? quote(label) : `label ${quote(label)}`)
		if (e.type === 'frame' && e.name) parts.push(`name ${quote(e.name)}`)
		if (e.strokeColor !== '#1e1e1e') parts.push(`stroke ${e.strokeColor}`)
		if (e.backgroundColor !== 'transparent') parts.push(`fill ${e.backgroundColor}`)
		if (e.angle) parts.push(`rotated ${round((e.angle * 180) / Math.PI)}°`)
		if (e.groupIds.length) parts.push(`group ${e.groupIds[e.groupIds.length - 1]}`)
		lines.push(parts.join(' '))
	}
	return lines.join('\n')
}
