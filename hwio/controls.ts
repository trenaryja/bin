/** What `hwio set` can change on a streaming camera, defined once: the CLI's help and completion, the socket's validation and the phone's `set` line all derive from it. */

import { messageOf } from '@trenaryja/config'
import * as R from 'remeda'
import type { OptionShape } from './steer'

type Control = {
	help: string
	/** What people type -> the phone's canonical form; throws naming the forms it takes. */
	parse: (value: string) => string
	/** The value that undoes it, for one named after what the camera then does; without one, `default` is sent as it is. */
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

/** `--set-wait`: how long a session's `adjust` waits for the camera's answer. */
export const SET_WAIT_OPTION = {
	default: '1',
	pattern: /^\d+(?:\.\d+)?$/,
	expected: 'seconds, 0 or more',
	help: "seconds `hwio set` waits for a phone's camera to say what it took, clamped or refused, before it prints the settings as asked and warns that no answer came; 1 = twenty times what an answer took over Wi-Fi (50 ms, measured), so only a slower link needs more; 0 = no wait",
} as const satisfies OptionShape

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
			throw new Error(`${key}=${typed}: ${key} ${messageOf(error)}`, {
				cause: error,
			})
		}
	})

/** The phone's control line setting `settings` on the camera `stream` comes from, numbers eased over `ms` along `ease`'s progress samples (linear by default). */
export const setLine = (stream: string, settings: readonly Setting[], ms: number, ease: readonly number[] = [0, 1]) =>
	`set ${stream} ${Math.round(ms)} ${ease.join(',')} ${settings.map(({ key, wire: value }) => `${key}=${value}`).join(' ')}`

const at = (...path: readonly string[]) => JSON.stringify(path)

/**
 * What the phone's stderr says of one setting it did not take as asked; undefined for any other line. `<streams>` is the stream it was asked of, then every other one its camera feeds: `front`, or `wide,tele`.
 * - Refused: `ignored <key>=<wire> for <streams>: <why>`.
 * - Clamped: `camera <id> <key> reaches <range>; <wire> clamped to <kept> for <streams>`, `kept` being what it applied.
 */
export const refusedSetting = (line: string): { stream: string; refusal: Refusal } | undefined => {
	const refused = /^ignored (?<key>[\w.-]+)=(?<wire>\S+) for (?<streams>[\w,-]+): /u.exec(line)
	const clamped =
		/^camera \S+ (?<key>[\w.-]+) reaches [^;]*; (?<wire>\S+) clamped to (?<kept>\S+) for (?<streams>[\w,-]+)$/u.exec(
			line,
		)
	const { key, wire: value, kept, streams } = (refused ?? clamped)?.groups ?? {}
	const [stream, ...beside] = streams?.split(',') ?? []
	if (!key || !value || !stream) return
	return { stream, refusal: { key, wire: value, ...(kept && { kept }), ...(beside.length > 0 && { beside }) } }
}

/**
 * What a line of the phone's stderr answers of the `set` lines it was given; undefined for any other line.
 * - One setting, taken or refused: `setting`, as the line asked it (`<key>=<wire>`).
 * - A clamp names none: the answer to its setting follows it.
 * - A whole line it could not run (`ignored "<line>": <why>`): that `line`, and `why`.
 */
const answerOf = (said: string): { setting?: string; line?: string; why?: string } | undefined => {
	const refusal = refusedSetting(said)?.refusal
	if (refusal) return refusal.kept === undefined ? { setting: `${refusal.key}=${refusal.wire}` } : {}
	return (
		/^camera \S+ (?<setting>[\w.-]+=\S+)(?: over \d+ ms)?$/u.exec(said) ??
		/^ignored "(?<line>set [^"]*)": (?<why>.*)$/u.exec(said)
	)?.groups
}

/** Whether `line` answers a setting asked of a phone's camera: each answer is news, however often it was said before. */
export const answersSetting = (line: string) => answerOf(line) !== undefined

/**
 * The `set` lines one live run is given with `send`, and the phone's answers to them: each line of its stderr is told to `heard`. What `send` returns resolves once every setting of its line was answered, with why where the phone refused the line whole, and never for a line whose answers don't come.
 * - An answer names no stream, so it goes to the oldest line waiting on that setting: the phone answers its lines in order. Every line goes through here, a rule's too, and one given up on still takes its own answer.
 */
export const settingAnswers = (send: (line: string) => void) => {
	const waiting: { line: string; left: string[]; answered: PromiseWithResolvers<string | undefined> }[] = []
	return {
		send: (line: string) => {
			const left = line.split(' ').filter((word) => word.includes('='))
			const answered: PromiseWithResolvers<string | undefined> = Promise.withResolvers()
			if (left.length > 0) waiting.push({ line, left, answered })
			else answered.resolve(undefined)
			send(line)
			return answered.promise
		},
		heard: (said: string) => {
			const { setting = '', line: ignored, why } = answerOf(said) ?? {}
			const index = waiting.findIndex(({ line, left }) => left.includes(setting) || line === ignored)
			const due = waiting[index]
			if (!due) return
			due.left = due.line === ignored ? [] : due.left.filter((word) => word !== setting)
			if (due.left.length === 0) due.answered.resolve(why)
			// Any line before it was passed over: its answers are not to come.
			waiting.splice(0, due.left.length === 0 ? index + 1 : index)
		},
	}
}

/** `wire` is what was asked; `kept`, when the camera clamped it rather than refused, what it applied; `beside`, the other streams that camera feeds. */
export type Refusal = { key: string; wire: string; kept?: string; beside?: readonly string[] }

/** The unit suffix `parse` reads back, for the settings a clamp can land on. */
const UNIT: Partial<Record<string, string>> = { zoom: 'x', shutter: 's', focus: 'd', wb: 'K' }
const isAbout = (refusal: Refusal, setting: Setting) => setting.wire === refusal.wire

/** What is turned off goes first: the phone refuses face priority or background blur while the other is on. */
const offFirst = (settings: readonly Setting[]) => R.sortBy(settings, ({ wire: value }) => value !== 'off')

/** A camera runs face priority or background blur, not both (`Controls.java` refuses the second while the first is on). */
const EXCLUDES: Partial<Record<string, ControlName>> = { face: 'blur', blur: 'face' }
/** The setting that holding `setting` keeps off: its pair, while it is held on and `holds` says nothing of that one. */
const keptOff = ({ key, wire: value }: Setting, holds: readonly Setting[]) =>
	value === 'on' && holds.every((held) => held.key !== EXCLUDES[key]) ? EXCLUDES[key] : undefined
const withKeptOff = (holds: readonly Setting[]): Setting[] => [
	...holds,
	...holds
		.map((setting) => keptOff(setting, holds))
		.filter(R.isDefined)
		.map((key) => ({ key, typed: 'off', wire: 'off' })),
]

/** A clamped ask as the camera kept it; any other as it was. */
const clampedTo = <T extends Setting>(setting: T, refusal: Refusal): T => {
	if (!isAbout(refusal, setting)) return setting
	const kept = String(Number(refusal.kept))
	return { ...setting, wire: kept, typed: `${kept}${UNIT[refusal.key] ?? ''}` }
}

type Asked = { phone: string; stream: string; history: (Setting & { at: number })[] }
/** Puts `asked`'s `id` back to what it `was` before `entry`. */
const undoing =
	(asked: Map<string, Asked>, { id, entry, was }: { id: string; entry: Asked; was?: Asked }) =>
	() => {
		// Asked again since: that ask's own undo comes back to this entry.
		if (asked.get(id) !== entry) entry.history = was?.history ?? []
		else if (was) asked.set(id, was)
		else asked.delete(id)
	}
/** `history` without the value refused, or with what the camera clamped it to in its place. */
const withoutRefused = (history: Asked['history'], refusal: Refusal) =>
	refusal.kept === undefined
		? history.filter((setting) => !isAbout(refusal, setting))
		: history.map((setting) => clampedTo(setting, refusal))

const resetOf = (key: Setting['key']) => (isControl(key) ? (controlOf(key).reset ?? 'default') : 'default')
const isReset = ({ key, wire: value }: Setting) => value === resetOf(key)

type Ask = { stream: string; setting: Setting }
/** Those of `asks`, oldest first, that change cameras at their defaults: a reset does only after another stream's ask, which may be a lens of the same camera. */
const effective = (asks: readonly Ask[]) =>
	asks.filter(
		({ setting }, index) =>
			!isReset(setting) ||
			asks.slice(0, index).some((before) => before.setting.key === setting.key && !isReset(before.setting)),
	)
const linesOf = (asks: readonly Ask[]) => asks.map(({ stream, setting }) => setLine(stream, [setting], 0))

/** Each camera feed's settings, kept so a camera that restarts (a drop, a turn, a lower rate) comes back set the same, under what `held` says a phone's rules hold for all its cameras, which wins while held. The streams it is given are camera streams. Owned by one session. */
export const controlMemory = (held: (phone: string) => readonly Setting[] = () => []) => {
	/** By phone, stream and setting: each value asked and not refused since its last reset, which comes first; latest last, so a refused one leaves the one before it. */
	const asked = new Map<string, Asked>()
	/** Orders asks across streams: where two lenses of one camera were set, the later ask wins again. */
	let asks = 0
	/** By phone and stream: the held settings its camera was last told, so a change sends only what differs. */
	const told = new Map<string, readonly Setting[]>()
	/** By phone, stream and setting, while a rule holds it: each value the camera refused or clamped, held or asked, by its `wire`. */
	const answered = new Map<string, Map<string, Refusal>>()

	/** The latest of each setting asked of `streams`, resets included, oldest ask first. */
	const askedOf = (phone: string, streams: readonly string[]) =>
		R.sortBy(
			asked
				.values()
				.filter((entry) => entry.phone === phone && streams.includes(entry.stream))
				.flatMap(({ stream, history }) => history.slice(-1).map((setting) => ({ stream, setting })))
				.toArray(),
			({ setting }) => setting.at,
		)
	/** `setting` as `stream`'s status shows it; undefined where the camera refused it. */
	const shown = (phone: string, stream: string, { key, typed, wire: value }: Setting) => {
		const answer = answered.get(at(phone, stream, key))?.get(value)
		if (!answer) return typed
		return answer.kept === undefined ? undefined : `${Number(answer.kept)}${UNIT[key] ?? ''}`
	}
	const resets = (keys: readonly Setting['key'][]) => keys.map((key) => ({ key, typed: 'default', wire: resetOf(key) }))
	/** What was asked of each stream's `keys`, oldest ask first across them all. */
	const askedLines = (phone: string, keys: ReadonlyMap<string, readonly string[]>) =>
		linesOf(
			effective(askedOf(phone, keys.keys().toArray()).filter((ask) => keys.get(ask.stream)?.includes(ask.setting.key))),
		)
	/** What is held on `stream`, less what its camera refused, which leaves what was asked in charge. */
	const holdingOn = (phone: string, stream: string) =>
		withKeptOff(held(phone).filter((setting) => shown(phone, stream, setting) !== undefined))
	const unanswer = (phone: string, streams: readonly string[], keys: readonly string[]) => {
		for (const stream of streams) for (const key of keys) answered.delete(at(phone, stream, key))
	}
	const forgetHeld = (phone: string, stream: string, refusal: Refusal, holding: Setting) => {
		const id = at(phone, stream, refusal.key)
		const answers = [holding, asked.get(id)?.history.at(-1)]
			.filter(R.isDefined)
			.filter((setting) => isAbout(refusal, setting))
			.map((setting) => [setting.wire, refusal] as const)
		answered.set(id, new Map([...(answered.get(id) ?? []), ...answers]))
		const freed = isAbout(refusal, holding) ? keptOff(holding, held(phone)) : undefined
		return freed ? askedLines(phone, new Map([stream, ...(refusal.beside ?? [])].map((lens) => [lens, [freed]]))) : []
	}
	const forgetAsked = (phone: string, stream: string, refusal: Refusal) => {
		const id = at(phone, stream, refusal.key)
		const entry = asked.get(id)
		if (!entry) return []
		const history = withoutRefused(entry.history, refusal)
		const due = history.at(-1)
		if (due) asked.set(id, { ...entry, history })
		else asked.delete(id)
		if (!due || due.at === entry.history.at(-1)?.at) return []
		// The camera's latest, whichever of its lenses asked it.
		const lenses = askedOf(phone, [stream, ...(refusal.beside ?? [])]).filter((ask) => ask.setting.key === refusal.key)
		return linesOf(effective(lenses).slice(-1))
	}
	return {
		/** Remembers camera `phone`'s `stream`'s `settings` and returns the `line` that sets them over `ms`; one a rule holds is remembered for when it ends, and the line keeps the held value. `undo` is for a line the phone refused whole, which changed no camera: what was asked before stands again. */
		ask: (phone: string, stream: string, words: readonly Setting[], ms: number) => {
			// The last word on a setting is the one that counts, so turning others off first can't change which that is.
			const settings = new Map(words.map((setting) => [setting.key, setting])).values().toArray()
			const undoes = settings.map((setting) => {
				const id = at(phone, stream, setting.key)
				const was = asked.get(id)
				answered.get(id)?.delete(setting.wire)
				const before = isReset(setting) ? [] : (was?.history.filter(({ wire: value }) => value !== setting.wire) ?? [])
				const entry: Asked = { phone, stream, history: [...before, { ...setting, at: asks++ }] }
				asked.set(id, entry)
				return undoing(asked, { id, entry, was })
			})
			const holding = holdingOn(phone, stream)
			const sent = settings.map((setting) => holding.find(({ key }) => key === setting.key) ?? setting)
			return {
				line: setLine(stream, offFirst(sent), ms),
				undo: () => void R.forEach(undoes, (undo) => undo()),
			}
		},
		/** The lines that set `phone`'s just-started `streams` back the way they were asked, then as its rules hold, at once: what was asked stays where the camera refuses the held value. */
		replay: (phone: string, streams: readonly string[]) => {
			const holding = withKeptOff(held(phone))
			for (const stream of streams) told.set(at(phone, stream), holding)
			// A restarted camera answers anew: what the last one refused, this one may take.
			unanswer(phone, streams, R.keys(CONTROLS))
			return [
				...linesOf(effective(askedOf(phone, streams))),
				...(holding.length > 0 ? streams.map((stream) => setLine(stream, offFirst(holding), 0)) : []),
			]
		},
		/**
		 * The lines that bring `phone`'s running `streams` in line with what its rules now hold, at once.
		 * - A setting let go is reset on every camera before what was asked of it is set again: lenses share a camera, so one lens's reset must not undo another's ask.
		 * - A held value replaced by another is let go first, so a camera refusing the new one is left with what was asked.
		 */
		follow: (phone: string, streams: readonly string[]) => {
			const now = withKeptOff(held(phone))
			const changes = streams.map((stream) => {
				const before = told.get(at(phone, stream)) ?? []
				told.set(at(phone, stream), now)
				const changed = now.filter(({ key, wire: value }) =>
					before.every((was) => was.key !== key || was.wire !== value),
				)
				const released = before.filter(({ key }) => now.every((is) => is.key !== key)).map(({ key }) => key)
				const replaced = changed.map(({ key }) => key).filter((key) => before.some((was) => was.key === key))
				unanswer(phone, [stream], [...released, ...changed.map(({ key }) => key)])
				return { stream, released, replaced, sent: offFirst([...resets(released), ...changed]) }
			})
			const lines = (of: (change: (typeof changes)[number]) => readonly Setting[]) =>
				changes.filter((change) => of(change).length > 0).map((change) => setLine(change.stream, of(change), 0))
			return [
				...lines(({ replaced }) => resets(replaced)),
				...askedLines(phone, new Map(changes.map(({ stream, replaced }) => [stream, replaced]))),
				...lines(({ sent }) => sent),
				...askedLines(phone, new Map(changes.map(({ stream, released }) => [stream, released]))),
			]
		},
		/**
		 * Drops what `phone`'s `stream` was asked that its camera refused, or keeps what it clamped to instead; returns the lines that set the camera as that leaves it.
		 * - A refused latest ask gives way to the one before it, and the camera's latest ask or reset, by any of its lenses, is sent again: it may have lost that, as one restarted or released by a rule has.
		 * - What was asked of a setting a rule holds stays as asked, to be tried again once none does; its refusal only shows in `of`.
		 * - A held face priority or blur the camera refuses gives back what was asked of the other.
		 */
		forget: (phone: string, stream: string, refusal: Refusal) => {
			// Not `holdingOn`: the kept-off one's refusal may come after the hold's own, and must not drop the ask.
			const holding = withKeptOff(held(phone)).find(({ key }) => key === refusal.key)
			return holding ? forgetHeld(phone, stream, refusal, holding) : forgetAsked(phone, stream, refusal)
		},
		/** The settings `phone`'s `stream` has, as typed: what was asked, under what is held. */
		of: (phone: string, stream: string) => {
			const settings = new Map<string, string>()
			const holds = held(phone)
			const own = askedOf(phone, [stream]).map((ask) => ask.setting)
			for (const setting of [...own.filter((ask) => !isReset(ask)), ...holds]) {
				const text = shown(phone, stream, setting)
				if (text !== undefined) settings.set(setting.key, text)
			}
			// One kept off only to let its pair on is named where it was asked for.
			for (const setting of holdingOn(phone, stream)) {
				const off = keptOff(setting, holds)
				if (off && settings.has(off)) settings.set(off, 'off')
			}
			return Object.fromEntries(settings)
		},
	}
}
