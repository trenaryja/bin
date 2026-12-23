/** What `cams set` can change on a streaming camera, defined once: the CLI's help and completion, the socket's validation and the phone's `set` line all derive from it. */

type Control = {
	help: string
	/** What people type -> the phone's canonical form; throws naming the forms it takes. */
	parse: (value: string) => string
	/** The value that undoes it: setting it forgets the setting rather than replaying it after restarts. Without one, `default` only forgets: the camera keeps what it has until it restarts. */
	reset?: string
	/** Whether `--over` eases it (a number), rather than switching at once. */
	eases?: boolean
}

const oneOf =
	(...values: string[]) =>
	(value: string) => {
		if (!values.includes(value)) throw new Error(`takes ${values.join(', ')}`)
		return value
	}

const number = (text: string, forms: string) => {
	const value = Number(text)
	if (text.trim() === '' || !Number.isFinite(value)) throw new Error(`takes ${forms}`)
	return value
}

const positive = (text: string, forms: string) => {
	const value = number(text, forms)
	if (value <= 0) throw new Error(`takes ${forms}`)
	return value
}

/** Keeps a number's digits short on the wire without rounding away what a person typed. */
const wire = (value: number) => String(Number(value.toPrecision(6)))

const WB_PRESETS = ['tungsten', 'warm-fluorescent', 'fluorescent', 'daylight', 'cloudy', 'shade'] as const

export const CONTROLS = {
	zoom: {
		help: '2, 2x, 0.6x: every lens of that camera follows; eases in log-zoom (each doubling takes equal time)',
		parse: (value) => wire(positive(value.replace(/[x×]$/, ''), 'a ratio: 2, 0.6x, 5x')),
		eases: true,
	},
	ev: {
		help: 'exposure compensation in stops: +1, -0.5, 0',
		parse: (value) => wire(number(value, 'stops: +1, -0.5, 0')),
		reset: '0',
		eases: true,
	},
	exposure: { help: 'auto, or lock: holds the exposure it has now', parse: oneOf('auto', 'lock'), reset: 'auto' },
	iso: {
		help: 'auto, or a sensitivity (100, 800): manual exposure, the shutter kept or set by `shutter`',
		parse: (value) => (value === 'auto' ? value : wire(positive(value, 'auto or a sensitivity: 100, 800'))),
		reset: 'auto',
		eases: true,
	},
	shutter: {
		help: 'auto, or a time: 1/60, 10ms, 0.01 (seconds); never longer than a frame, so the rate holds',
		parse: (value) => {
			if (value === 'auto') return value
			const forms = 'auto or a time: 1/60, 10ms, 0.01'
			const fraction = /^1\/(.+)$/.exec(value)
			if (fraction) return wire(1 / positive(fraction[1] ?? '', forms))
			if (value.endsWith('ms')) return wire(positive(value.slice(0, -2), forms) / 1000)
			return wire(positive(value.replace(/s$/, ''), forms))
		},
		reset: 'auto',
		eases: true,
	},
	focus: {
		help: 'auto (smooth continuous video focus), lock (holds where it is), or a distance: 50cm, 2m, inf, 0.5d (diopters); eases for a rack focus',
		parse: (value) => {
			if (value === 'auto' || value === 'lock') return value
			if (value === 'inf') return '0'
			const forms = 'auto, lock, or a distance: 50cm, 2m, inf, 0.5d'
			const match = /^([\d.]+)(cm|m|d)$/.exec(value)
			if (!match) throw new Error(`takes ${forms}`)
			const amount = positive(match[1] ?? '', forms)
			// Camera2 focuses in diopters: one over the distance in meters.
			return wire(match[2] === 'd' ? amount : 1 / (match[2] === 'cm' ? amount / 100 : amount))
		},
		reset: 'auto',
		eases: true,
	},
	wb: {
		help: `white balance: auto, lock, ${WB_PRESETS.join(', ')}, or a color temperature: 5600K (exact on Android 16+, else the nearest preset)`,
		parse: (value) => {
			if (value === 'auto' || value === 'lock' || WB_PRESETS.some((preset) => preset === value)) return value
			const match = /^(\d+)k$/i.exec(value)
			if (!match) throw new Error(`takes auto, lock, ${WB_PRESETS.join(', ')}, or kelvin: 5600K`)
			return wire(positive(match[1] ?? '', 'kelvin: 5600K'))
		},
		reset: 'auto',
		eases: true,
	},
	point: {
		help: 'where focus and exposure look: x,y from the top left of the picture as shown, 0-1 (0.5,0.4), optionally ,size (a share of its short side), or auto',
		parse: (value) => {
			if (value === 'auto') return value
			const forms = 'auto, or x,y[,size] each 0-1: 0.5,0.4'
			const parts = value.split(',').map((part) => number(part, forms))
			if (parts.length < 2 || parts.length > 3 || parts.some((part) => part < 0 || part > 1))
				throw new Error(`takes ${forms}`)
			return parts.map(wire).join(',')
		},
		reset: 'auto',
		eases: true,
	},
	face: { help: 'on: focus and exposure favor faces; off', parse: oneOf('on', 'off'), reset: 'off' },
	flicker: {
		help: 'anti-banding under mains lights: auto, 50, 60 (Hz), off',
		parse: oneOf('auto', '50', '60', 'off'),
		reset: 'auto',
	},
	torch: {
		help: 'on, off, or a brightness 0-1 (0.3): the flash as a light, dimmable on Android 15+ where its torch has levels (Pixel 7 Pro: 45, 10 Pro XL: 21)',
		parse: (value) => {
			if (value === 'on' || value === 'off') return value
			const forms = 'on, off, or a brightness above 0 up to 1: 0.3'
			const share = positive(value, forms)
			if (share > 1) throw new Error(`takes ${forms}`)
			return wire(share)
		},
		reset: 'off',
	},
	stabilize: {
		help: 'off (the default: stabilizing holds frames back; a still webcam wants them now), on (video: smoothest, most delay), or preview (steadies what is shown without holding frames back; Pixel 7 Pro, 10 Pro XL)',
		parse: oneOf('off', 'on', 'preview'),
		reset: 'off',
	},
	blur: {
		help: "on or off: the camera's own continuous background blur (bokeh); up to 1920x1080 where offered (Pixel 7 Pro, 10 Pro XL), not with face=on",
		parse: oneOf('on', 'off'),
		reset: 'off',
	},
	lowlight: {
		help: "on or off: the camera's low-light boost, brighter in the dark at the cost of noise and rate (Android 15+, where offered: Pixel 10 Pro XL)",
		parse: oneOf('on', 'off'),
		reset: 'off',
	},
	ois: { help: 'optical stabilization: on or off', parse: oneOf('on', 'off') },
	noise: { help: 'noise reduction: off, fast, hq', parse: oneOf('off', 'fast', 'hq') },
	edge: { help: 'sharpening: off, fast, hq', parse: oneOf('off', 'fast', 'hq') },
	hotpixel: { help: 'hot-pixel correction: off, fast, hq', parse: oneOf('off', 'fast', 'hq') },
	shading: {
		help: 'lens shading correction (off darkens the corners): off, fast, hq',
		parse: oneOf('off', 'fast', 'hq'),
	},
	aberration: { help: 'color fringe correction: off, fast, hq', parse: oneOf('off', 'fast', 'hq') },
	distortion: { help: 'lens distortion correction: off, fast, hq', parse: oneOf('off', 'fast', 'hq') },
	tonemap: { help: 'tone mapping: fast, hq', parse: oneOf('fast', 'hq') },
	facedetect: {
		help: 'face detection on every frame: off, simple, full (face=on works without it)',
		parse: oneOf('off', 'simple', 'full'),
	},
} as const satisfies Record<string, Control>
/** Every setting a phone not listed above lets a camera be given: any Camera2 request key by name, vendor keys too. */
const RAW_KEY = /^[a-z][\w-]*(?:\.[\w-]+)+$/i
export const RAW_HELP =
	'any request key the camera takes, by name, vendor keys too: android.hotPixel.mode=0, a,b lists, rectangles l,t,r,b, sizes WxH, regions x,y,w,h,weight; default gives it back (a wrong name lists every key it takes)'
type RawKey = `${string}.${string}`
const isRawKey = (key: string): key is RawKey => RAW_KEY.test(key)
export type ControlName = keyof typeof CONTROLS

export const SET_OPTIONS = {
	over: { default: '0', help: 'milliseconds settings that are numbers ease over; 0 switches at once' },
} as const

export const SET_SWITCHES = {
	reset: { help: 'return every setting of the feed to default' },
} as const

const isControl = (key: string): key is ControlName => Object.hasOwn(CONTROLS, key)
const controlOf = (key: ControlName): Control => CONTROLS[key]

export type Setting = { key: ControlName | RawKey; typed: string; wire: string }

/** `key=value` words as people type them; errors name the bad word and what it takes. */
export const parseSettings = (words: readonly string[]): Setting[] =>
	words.map((word) => {
		const [key = '', typed = ''] = word.split(/=(.*)/s, 2)
		if (isRawKey(key)) {
			if (!/^[\w.,+-]+$/.test(typed)) throw new Error(`${key} takes a number, true, false, a,b list, WxH or default`)
			return { key, typed, wire: typed }
		}
		if (!isControl(key)) throw new Error(`no setting "${key}" — settings: ${Object.keys(CONTROLS).join(', ')}`)
		if (!word.includes('='))
			throw new Error(`${key} needs a value: ${key}=<value> or ${key}=default (${CONTROLS[key].help})`)
		if (typed === 'default') return { key, typed, wire: controlOf(key).reset ?? 'default' }
		try {
			return { key, typed, wire: CONTROLS[key].parse(typed) }
		} catch (error) {
			throw new Error(`${key}=${typed}: ${key} ${error instanceof Error ? error.message : String(error)}`, {
				cause: error,
			})
		}
	})

/** The phone's control line setting `settings` on the camera `stream` comes from, numbers eased over `ms` along `ease`'s progress samples (linear by default). */
export const setLine = (stream: string, settings: readonly Setting[], ms: number, ease: readonly number[] = [0, 1]) => {
	// A named control without a reset has nothing to send for `default`: the phone has no way back but a restart.
	const sent = settings.filter(
		({ key, wire: value }) =>
			value !== 'default' || isRawKey(key) || !isControl(key) || controlOf(key).reset !== undefined,
	)
	return sent.length === 0
		? ''
		: `set ${stream} ${Math.round(ms)} ${ease.join(',')} ${sent.map(({ key, wire: value }) => `${key}=${value}`).join(' ')}`
}

const at = (phone: string, stream: string, key: string) => JSON.stringify([phone, stream, key])

/** What the phone's stderr says of one setting it did not take as asked: `ignored <key>=<wire>: <why>` (refused), or `camera <id> <key> reaches <range>; <wire> clamped to <kept>` (kept: what it applied). Undefined for any other line. */
export const refusedSetting = (line: string): Refusal | undefined => {
	const [, key, value] = /^ignored ([\w.-]+)=(\S+): /u.exec(line) ?? []
	if (key && value) return { key, wire: value }
	const [, clamped, asked, kept] = /^camera \S+ ([\w.-]+) reaches [^;]*; (\S+) clamped to (\S+)$/u.exec(line) ?? []
	return clamped && asked && kept ? { key: clamped, wire: asked, kept } : undefined
}

/** `wire` is what was asked; `kept`, when the camera clamped it rather than refused, what it applied. */
export type Refusal = { key: string; wire: string; kept?: string }

/** The unit suffix `parse` reads back, for the settings a clamp can land on. */
const UNIT: Partial<Record<string, string>> = { zoom: 'x', focus: 'd', wb: 'K' }
const same = (sent: string, asked: string) => Number(Number(sent).toPrecision(4)) === Number(asked)

/** Each camera feed's settings, kept so a camera that restarts (a drop, a turn, a lower rate) comes back set the same. Owned by one session. */
export const controlMemory = () => {
	/** By phone, stream and setting, oldest ask first: where two lenses of one camera were set, the later ask wins again. */
	const asked = new Map<string, { phone: string; stream: string; setting: Setting }>()
	return {
		/** Remembers camera `phone`'s `stream`'s `settings` and returns the line that sets them over `ms`. */
		ask: (phone: string, stream: string, settings: readonly Setting[], ms: number) => {
			for (const setting of settings) {
				asked.delete(at(phone, stream, setting.key))
				const reset = isControl(setting.key) ? (controlOf(setting.key).reset ?? 'default') : 'default'
				if (setting.wire !== reset) asked.set(at(phone, stream, setting.key), { phone, stream, setting })
			}
			return setLine(stream, settings, ms)
		},
		/** The lines that set `phone`'s just-started `streams` back the way they were asked, at once. */
		replay: (phone: string, streams: readonly string[]) =>
			asked
				.values()
				.filter((entry) => entry.phone === phone && streams.includes(entry.stream))
				.map(({ stream, setting }) => setLine(stream, [setting], 0))
				.toArray(),
		/** Drops what `phone`'s `streams` were asked that the camera refused, or keeps what it clamped to instead, unless asked otherwise since. */
		forget: (phone: string, streams: readonly string[], refusal: Refusal) => {
			for (const stream of streams) {
				const id = at(phone, stream, refusal.key)
				const entry = asked.get(id)
				if (!entry) continue
				if (refusal.kept === undefined) {
					if (entry.setting.wire === refusal.wire) asked.delete(id)
				} else if (same(entry.setting.wire, refusal.wire)) {
					const kept = String(Number(refusal.kept))
					asked.set(id, {
						...entry,
						setting: { ...entry.setting, wire: kept, typed: `${kept}${UNIT[refusal.key] ?? ''}` },
					})
				}
			}
		},
		of: (phone: string, stream: string) =>
			Object.fromEntries(
				asked
					.values()
					.filter((entry) => entry.phone === phone && entry.stream === stream)
					.map(({ setting }) => [setting.key, setting.typed]),
			),
	}
}
