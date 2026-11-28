// Renders the scene to a PNG so the agent can see layout, overlaps, and freehand drawings.
// It draws clean geometry rather than Excalidraw's hand-drawn strokes.
//
// The scene is drawn as ImageMagick MVG. ImageMagick's SVG reader drops strokes on some builds,
// and headless Chrome paints blank pages inside the plugin's sandbox, but MVG renders reliably.

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { type El, type Elements, sceneBounds } from './scene'

const padding = 40
const maxSide = 1600

const n = (value: number) => Math.round(value * 100) / 100
const str = (text: string) => `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
const color = (value: string) => (value === 'transparent' ? 'none' : str(value))

const strokeStyle = (e: El): string[] => {
	const lines = [`stroke ${color(e.strokeColor)}`, `stroke-width ${e.strokeWidth}`, 'stroke-linecap round', 'stroke-linejoin round']
	if (e.strokeStyle === 'dashed') lines.push(`stroke-dasharray ${e.strokeWidth * 4} ${e.strokeWidth * 3}`)
	else if (e.strokeStyle === 'dotted') lines.push(`stroke-dasharray ${e.strokeWidth} ${e.strokeWidth * 3}`)
	return lines
}

const pointList = (points: [number, number][]) => points.map(([x, y]) => `${n(x)},${n(y)}`).join(' ')

const arrowhead = (tip: [number, number], from: [number, number], e: El): string => {
	const angle = Math.atan2(tip[1] - from[1], tip[0] - from[0])
	const size = 10 + e.strokeWidth * 2
	const wing = (side: number): [number, number] => [tip[0] - size * Math.cos(angle + side * 0.45), tip[1] - size * Math.sin(angle + side * 0.45)]
	return `polyline ${pointList([wing(1), tip, wing(-1)])}`
}

const textLines = (e: El, x: number, anchor: string): string[] => {
	const fontSize = e.fontSize ?? 20
	const lineHeight = (e.lineHeight ?? 1.25) * fontSize
	const family = e.fontFamily === 3 || e.fontFamily === 8 ? 'DejaVu-Sans-Mono' : 'DejaVu-Sans'
	return [
		'stroke none',
		`fill ${color(e.strokeColor)}`,
		`font ${str(family)}`,
		`font-size ${fontSize}`,
		`text-anchor ${anchor}`,
		...(e.text ?? '').split('\n').map((line, i) => `text ${n(x)},${n(e.y + lineHeight * i + fontSize * 0.95)} ${str(line)}`),
	]
}

const shape = (e: El, elements: Elements): string[] => {
	const cx = e.x + e.width / 2
	const cy = e.y + e.height / 2
	const fill = `fill ${color(e.backgroundColor)}`
	switch (e.type) {
		case 'rectangle': {
			const r = e.roundness ? Math.min(e.width, e.height) * 0.15 : 0
			return [fill, ...strokeStyle(e), `roundrectangle ${n(e.x)},${n(e.y)} ${n(e.x + e.width)},${n(e.y + e.height)} ${n(r)},${n(r)}`]
		}
		case 'image':
		case 'embeddable':
		case 'iframe':
			return [
				'fill none',
				'stroke "#888888"',
				'stroke-width 1',
				`rectangle ${n(e.x)},${n(e.y)} ${n(e.x + e.width)},${n(e.y + e.height)}`,
				...textLines({ ...e, text: `[${e.type}]`, strokeColor: '#888888', fontSize: 14, y: cy - 8 }, cx, 'middle'),
			]
		case 'frame':
		case 'magicframe':
			return [
				'fill none',
				'stroke "#999999"',
				'stroke-width 1',
				`rectangle ${n(e.x)},${n(e.y)} ${n(e.x + e.width)},${n(e.y + e.height)}`,
				...textLines({ ...e, text: e.name ?? 'Frame', strokeColor: '#666666', fontSize: 14, y: e.y - 22 }, e.x, 'start'),
			]
		case 'ellipse':
			return [fill, ...strokeStyle(e), `ellipse ${n(cx)},${n(cy)} ${n(e.width / 2)},${n(e.height / 2)} 0,360`]
		case 'diamond':
			return [fill, ...strokeStyle(e), `polygon ${pointList([[cx, e.y], [e.x + e.width, cy], [cx, e.y + e.height], [e.x, cy]])}`]
		case 'arrow':
		case 'line':
		case 'freedraw': {
			const points = (e.points ?? []).map(([px, py]) => [e.x + px, e.y + py] as [number, number])
			if (points.length < 2) return []
			const closed = e.type === 'line' && e.polygon
			const lines = [closed ? fill : 'fill none', ...strokeStyle(e), `${closed ? 'polygon' : 'polyline'} ${pointList(points)}`]
			if (e.endArrowhead || e.startArrowhead) lines.push('fill none', 'stroke-dasharray none')
			if (e.endArrowhead) lines.push(arrowhead(points[points.length - 1], points[points.length - 2], e))
			if (e.startArrowhead) lines.push(arrowhead(points[0], points[1], e))
			return lines
		}
		case 'text': {
			const anchor = e.textAlign === 'center' ? 'middle' : e.textAlign === 'right' ? 'end' : 'start'
			const x = anchor === 'middle' ? cx : anchor === 'end' ? e.x + e.width : e.x
			// Excalidraw hides the part of an arrow under its label.
			const onArrow = e.containerId && elements.get(e.containerId)?.type === 'arrow'
			const backing = onArrow ? ['stroke none', 'fill white', `rectangle ${n(e.x - 4)},${n(e.y)} ${n(e.x + e.width + 4)},${n(e.y + e.height)}`] : []
			return [...backing, ...textLines(e, x, anchor)]
		}
		default:
			return []
	}
}

export const toMVG = (elements: Elements): { mvg: string; width: number; height: number } | null => {
	const visible = [...elements.values()].filter((e) => !e.isDeleted).sort((a, b) => ((a.index ?? '') < (b.index ?? '') ? -1 : 1))
	const bounds = sceneBounds(visible)
	if (!bounds) return null
	const sceneWidth = bounds.maxX - bounds.minX + padding * 2
	const sceneHeight = bounds.maxY - bounds.minY + padding * 2
	const scale = Math.min(1, maxSide / Math.max(sceneWidth, sceneHeight))
	const width = Math.ceil(sceneWidth * scale)
	const height = Math.ceil(sceneHeight * scale)
	const lines = [`viewbox 0 0 ${width} ${height}`, 'push graphic-context', 'fill white', `rectangle 0,0 ${width},${height}`, 'pop graphic-context']
	lines.push('push graphic-context', `affine ${n(scale)},0,0,${n(scale)},${n((padding - bounds.minX) * scale)},${n((padding - bounds.minY) * scale)}`)
	for (const e of visible) {
		const body = shape(e, elements)
		if (body.length === 0) continue
		lines.push('push graphic-context')
		if (e.opacity < 100) lines.push(`opacity ${e.opacity / 100}`)
		if (e.angle) {
			const cx = e.x + e.width / 2
			const cy = e.y + e.height / 2
			lines.push(`translate ${n(cx)},${n(cy)}`, `rotate ${n((e.angle * 180) / Math.PI)}`, `translate ${n(-cx)},${n(-cy)}`)
		}
		lines.push(...body, 'pop graphic-context')
	}
	lines.push('pop graphic-context')
	return { mvg: lines.join('\n'), width, height }
}

type Shell = (strings: TemplateStringsArray, ...values: unknown[]) => Promise<{ exitCode: number; stdout: string; stderr: string }>

/** Rasterizes the scene with ImageMagick 7 (magick) or 6 (convert). Returns null when neither works. */
export const toPNG = async (elements: Elements, $: Shell): Promise<Uint8Array | null> => {
	const rendered = toMVG(elements)
	if (!rendered) return null
	const dir = await mkdtemp(path.join(tmpdir(), 'excalidraw-'))
	try {
		const mvgPath = path.join(dir, 'board.mvg')
		const pngPath = path.join(dir, 'board.png')
		await writeFile(mvgPath, rendered.mvg)
		const size = `${rendered.width}x${rendered.height}`
		for (const tool of ['magick', 'convert']) {
			try {
				const result = await $`${tool} -size ${size} ${'mvg:' + mvgPath} ${pngPath}`
				if (result.exitCode === 0) return new Uint8Array(await readFile(pngPath))
			} catch {
				// Not installed; try the next one.
			}
		}
		return null
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
}
