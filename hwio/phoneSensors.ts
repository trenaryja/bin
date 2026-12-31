import { type Found, type Rates, slug } from './signals'

const AXES = ['x', 'y', 'z'] as const
const WITH_BIAS = [...AXES, 'bias.x', 'bias.y', 'bias.z'] as const
const TURN = [...AXES, 'w', 'accuracy'] as const

/** What Android says each sensor type's values are (`SensorEvent.values` in its reference): their unit, and each one's name where a type gives several. `battery` and `state` are hwio's own, for what is paired over Bluetooth. A maker's own type is here by its whole name once its values are measured, and has the rest of what it gives, as any type not here has every value, numbered. */
const TYPES: Record<string, { name?: string; unit?: string; parts?: readonly string[] }> = {
	accelerometer: { unit: 'm/s2', parts: AXES },
	'accelerometer-uncalibrated': { unit: 'm/s2', parts: WITH_BIAS },
	gravity: { unit: 'm/s2', parts: AXES },
	'linear-acceleration': { unit: 'm/s2', parts: AXES },
	gyroscope: { unit: 'rad/s', parts: AXES },
	'gyroscope-uncalibrated': { unit: 'rad/s', parts: WITH_BIAS },
	'magnetic-field': { unit: 'uT', parts: AXES },
	'magnetic-field-uncalibrated': { unit: 'uT', parts: WITH_BIAS },
	orientation: { unit: 'deg', parts: ['azimuth', 'pitch', 'roll'] },
	'rotation-vector': { parts: TURN },
	'game-rotation-vector': { parts: TURN },
	'geomagnetic-rotation-vector': { parts: TURN },
	light: { unit: 'lx' },
	pressure: { unit: 'hPa' },
	proximity: { unit: 'cm' },
	'relative-humidity': { unit: '%' },
	'ambient-temperature': { unit: 'Cel' },
	'heart-rate': { unit: '/min' },
	'hinge-angle': { unit: 'deg' },
	battery: { unit: '%', parts: ['', 'left', 'right', 'case'] },
	state: { name: 'battery', parts: ['left.charging', 'left.worn', 'right.charging', 'right.worn', 'case.charging'] },
	'step-counter': {},
	'device-orientation': {},
	// Measured on a Pixel 10 Pro XL held to a screen: red, green and blue each most in its own of values 6-8, 5 over them all.
	'com.google.sensor.color': { parts: ['1', '2', '3', '4', 'clear', 'red', 'green', 'blue'] },
}

/** One line of the phone's sensors run (`Sensors.java`) -> its signals and when on the phone's boot clock, ms; anything else -> undefined. A sensor is named by its type (`light`, `accelerometer.x`), one that isn't its type's default by its own name too. */
export const parseSensor = (line: string) => {
	const [type, label = '', main, ns, values] = line.split('\t', 5)
	if (!type || !ns || !values) return
	const kind = slug(type.split('.').at(-1) ?? '')
	const maker = TYPES[type]
	const known = maker ?? TYPES[kind]
	const read = values.split(',').map(Number)
	const numbered = known === maker && (maker !== undefined || read.length > 1)
	const parts = numbered ? read.map((_, i) => maker?.parts?.[i] ?? String(i + 1)) : (known?.parts ?? [''])
	const found = parts.flatMap((part, i): Found[] => {
		const value = read[i]
		const name = [known?.name ?? kind, main === '1' ? '' : slug(label), part].filter(Boolean).join('.')
		return value === undefined || Number.isNaN(value) ? [] : [{ name, value, ...(known?.unit && { unit: known.unit }) }]
	})
	return { phoneMs: Number(ns) / 1e6, found }
}

/** The rate asked of each kind of sensor `rates` names, for the phone to run them by: a name's first part is its kind, a kind named whole can be off, and one named by a part (`accelerometer.x`) runs at its fastest. */
export const sensorKinds = ({ named }: Rates) => {
	const kinds = new Map<string, number | undefined>()
	for (const [name, everyMs] of named.toSorted(([a], [b]) => a.length - b.length)) {
		const kind = name.split('.', 1)[0] ?? name
		const known = kinds.get(kind)
		if (kind === name || !kinds.has(kind)) kinds.set(kind, everyMs)
		else if (everyMs !== undefined) kinds.set(kind, Math.min(everyMs, known ?? everyMs))
	}
	return kinds
}
