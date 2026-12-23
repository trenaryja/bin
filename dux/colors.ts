import { daisyThemeMap, tailwindColors } from '@trenaryja/ui'
import chroma from 'chroma-js'

const theme = daisyThemeMap.dark

function oklchToHex(oklch: string): string {
	return chroma(oklch).hex()
}

function themeColor(key: keyof typeof theme.theme): string {
	const value = theme.theme[key]
	return value ? oklchToHex(value) : '#ffffff'
}

function tw(name: keyof typeof tailwindColors): string {
	return oklchToHex(tailwindColors[name]['400'])
}

export const ui = {
	primary: themeColor('--color-primary'),
	secondary: themeColor('--color-secondary'),
	accent: themeColor('--color-accent'),
	info: themeColor('--color-info'),
	success: themeColor('--color-success'),
	warning: themeColor('--color-warning'),
	error: themeColor('--color-error'),
	muted: themeColor('--color-neutral-content'),
	text: themeColor('--color-base-content'),
}

export const EXT_COLORS: Record<string, string> = {
	// code
	ts: tw('cyan'),
	tsx: tw('cyan'),
	js: tw('yellow'),
	jsx: tw('yellow'),
	rs: tw('orange'),
	go: tw('sky'),
	py: tw('blue'),
	rb: tw('red'),
	// data
	json: tw('gray'),
	yaml: tw('gray'),
	yml: tw('gray'),
	toml: tw('gray'),
	csv: tw('gray'),
	xml: tw('gray'),
	// media
	png: tw('fuchsia'),
	jpg: tw('fuchsia'),
	jpeg: tw('fuchsia'),
	gif: tw('fuchsia'),
	svg: tw('fuchsia'),
	mp4: tw('fuchsia'),
	mp3: tw('fuchsia'),
	wav: tw('fuchsia'),
	// docs
	md: tw('neutral'),
	txt: tw('neutral'),
	pdf: tw('red'),
	// archives
	zip: tw('red'),
	tar: tw('red'),
	gz: tw('red'),
	dmg: tw('red'),
	// build
	o: tw('gray'),
	d: tw('gray'),
	wasm: tw('green'),
}

export function getFileColor(name: string, isDir: boolean): string | undefined {
	if (isDir) return ui.info
	const dot = name.lastIndexOf('.')
	return dot === -1 ? undefined : EXT_COLORS[name.slice(dot + 1)]
}
