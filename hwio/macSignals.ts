import { dlopen, FFIType, ptr } from 'bun:ffi'
import * as R from 'remeda'
import { askedOf } from './computed'
import { COMPUTER } from './computerName'
import type { Feed } from './core'
import type { Devices } from './devices'
import { earbudsNear } from './macEarbuds'
import { macTraffic } from './macTraffic'
import { cstring, type Objc, objc } from './objc'
import { isApp } from './ownApp'
import {
	type Asker,
	type Found,
	numbered,
	NUMBERED,
	parseRates,
	rateOf,
	type Rates,
	SENSORS as SENSORS_FEED,
	slug,
	THERMAL_STATES,
	timed,
} from './signals'

/** The sensors a Mac gives any program, no admin asked, through calls Apple doesn't document: each kind's HID usage page and usage, and the event type its value comes as. */
const SENSORS = [
	{ kind: 'temperature', unit: 'Cel', page: 0xff_00, usage: 5, type: 15, labeled: true },
	// Named as a phone's is: its label (`ALS`) only says the kind again.
	{ kind: 'light', unit: 'lx', page: 0xff_00, usage: 4, type: 12, labeled: false },
] as const

/** The Mac's controller (SMC), as its open-source readers know it: the call that asks, its two questions, and where each field sits in the 80 bytes asked and answered. */
const SMC = { call: 2, info: 9, read: 5, bytes: 80, size: 28, result: 40, question: 42, data: 48 } as const
const ABSOLUTE_ZERO_C = -273.15
/** What a Mac's battery says when it can't tell how long is left. */
const NO_ESTIMATE = 65_535
/**
 * How long a first pass waits to hear the earbuds joined to the Mac.
 * - A pair joined to a Mac was first heard 1.8 to 4.2 s after hwio started, and spoke every 2.4 s at longest (measured).
 */
const EARBUDS_WAIT_MS = 4500

const SIDES = ['left', 'right'] as const
/** The percent between two levels earbuds can say in a broadcast. */
const LEVEL_STEP = 10

/** The Mac's own battery, by `power`'s names: any other name under `battery` is of something joined to it. */
const OWN_BATTERY = new Set(['health', 'cycles', 'voltage', 'current', 'remaining'].map((part) => `battery.${part}`))
/** A name that heads whether something joined is in an ear: its own, a bud's, or that reading's. */
const HEADS_WORN = new RegExp(
	String.raw`^battery\.(?:[^.$]+(?:\.(?:left|right))?|[^.]+\.(?:left|right)\.worn(?:${NUMBERED})?\$?)$`,
)
/** Whether `rates` may ask whether a bud is worn, which earbuds say over Bluetooth alone, heard only as the app (`earbudsNear`). */
const asksWorn = (rates: Rates) =>
	rateOf(rates)('battery.*.left.worn') !== undefined ||
	rates.named.some(([name, ms]) => ms !== undefined && HEADS_WORN.test(name) && !OWN_BATTERY.has(name))
/** Whether reading `feed`, its sensors at `every` or its picture or sound carrying `readings`, takes a leave macOS files under the app that asks (`becomeApp`): this Mac's feeds do, its sensors and any device's readings only where they ask whether its earbuds are worn. */
export const needsLeave = (
	{ phone, stream }: Feed,
	{ every, readings }: { every: string; readings: string },
	devices: Pick<Devices, 'signals' | 'known'>,
) => {
	if (phone === COMPUTER && stream !== SENSORS_FEED) return true
	const rates = parseRates(stream === SENSORS_FEED ? every : readings)
	return askedOf(devices, { device: phone, rates, of: COMPUTER }).some(asksWorn)
}

const thermal = (cocoa: Objc) => {
	const state = Number(cocoa.send(cocoa.send(cocoa.classOf('NSProcessInfo'), 'processInfo'), 'thermalState') ?? 0)
	return THERMAL_STATES[state] ?? String(state)
}

/** What the earbuds joined to the Mac say of whether they are worn: Bluetooth starts at the first of their buds that is asked it, nothing else needing it. */
const wornBuds = (cocoa: Objc, ask: Asker) => {
	let near: ReturnType<typeof earbudsNear> | undefined
	let began = 0
	let isFirst = true
	/** Whether the being worn of any of `buds` is asked, each by the name `numbered` gives it: pairs of one name are `-2`, `-3` and on. */
	const isAsked = (buds: readonly string[]) =>
		numbered(buds.map((bud) => ({ name: `${bud}.worn` }))).some(({ name }) => ask.wants(name))
	/** Each pair heard near; listens once any of `buds` is asked. */
	const heard = (buds: readonly string[]) => {
		if (!near && isApp() && isAsked(buds)) [near, began] = [earbudsNear(cocoa), Date.now()]
		return near?.() ?? []
	}
	/** Waits, a first pass only, for the pairs `names` reads to be heard: they speak seconds apart, and one pass would miss them. */
	const settle = async (names: () => readonly string[]) => {
		if (!isFirst) return
		isFirst = false
		for (;;) {
			const read = names()
			const waits =
				near &&
				Date.now() - began < EARBUDS_WAIT_MS &&
				isAsked(read.filter((name) => /\.(?:left|right)$/.test(name))) &&
				read.every((name) => !name.endsWith('.worn'))
			if (!waits) return
			await Bun.sleep(50)
		}
	}
	return { heard, settle, close: () => near?.close() }
}

/** What a Mac's body tells, no admin asked: how far its lid is open, how bright each screen that says is, its Wi-Fi link, and the battery of each thing joined to it. */
const body = (cocoa: Objc, ask: Asker) => {
	const iokit = dlopen('/System/Library/Frameworks/IOKit.framework/IOKit', {
		IOHIDManagerCreate: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.ptr },
		IOHIDManagerSetDeviceMatching: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.void },
		IOHIDManagerOpen: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
		IOHIDManagerCopyDevices: { args: [FFIType.ptr], returns: FFIType.ptr },
		IOHIDManagerClose: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
		IOHIDDeviceOpen: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
		IOHIDDeviceClose: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
		IOHIDDeviceGetReport: {
			args: [FFIType.ptr, FFIType.u32, FFIType.i64, FFIType.ptr, FFIType.ptr],
			returns: FFIType.i32,
		},
		IOPSCopyPowerSourcesByType: { args: [FFIType.i32], returns: FFIType.ptr },
		IOPSCopyPowerSourcesList: { args: [FFIType.ptr], returns: FFIType.ptr },
		IOPSGetPowerSourceDescription: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
	})
	const graphics = dlopen('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics', {
		CGGetOnlineDisplayList: { args: [FFIType.u32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
	})
	const services = dlopen('/System/Library/PrivateFrameworks/DisplayServices.framework/DisplayServices', {
		DisplayServicesGetBrightness: { args: [FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
	})
	const [{ symbols: io }, { symbols: screens }, { symbols: display }] = [iokit, graphics, services]
	// The lid's hinge is a HID orientation sensor (usage page 0x20, usage 0x8A) on MacBooks that have one.
	const hinges = io.IOHIDManagerCreate(null, 0)
	io.IOHIDManagerSetDeviceMatching(
		hinges,
		cocoa.plist(
			'<dict><key>PrimaryUsagePage</key><integer>32</integer><key>PrimaryUsage</key><integer>138</integer></dict>',
		),
	)
	io.IOHIDManagerOpen(hinges, 0)
	const hingeSet = io.IOHIDManagerCopyDevices(hinges)
	const hinge = cocoa.send(hingeSet, 'anyObject')
	if (hinge) io.IOHIDDeviceOpen(hinge, 0)

	const joined = ask('battery')
	const earbuds = wornBuds(cocoa, ask)
	const lid = (): Found[] => {
		// Feature report 1 is its number, then the angle as 16 bits, low byte first (measured: M4 Pro, 116 at 116°).
		const [report, length] = [new Uint8Array(8), new BigInt64Array([8n])]
		const failed = !hinge || io.IOHIDDeviceGetReport(hinge, 2, 1, ptr(report), ptr(length))
		return failed ? [] : [{ name: 'lid', value: new DataView(report.buffer).getUint16(1, true), unit: 'deg' }]
	}
	const brightness = () => {
		const [ids, count, level] = [new Uint32Array(16), new Uint32Array(1), new Float32Array(1)]
		screens.CGGetOnlineDisplayList(ids.length, ptr(ids), ptr(count))
		// A screen that doesn't say (most that aren't Apple's) answers with an error and is left out.
		return [...ids.subarray(0, count[0])].flatMap((id): Found[] =>
			display.DisplayServicesGetBrightness(id, ptr(level))
				? []
				: [{ name: 'brightness', value: Math.round((level[0] ?? 0) * 1000) / 10, unit: '%' }],
		)
	}
	const wifi = (): Found[] => {
		const link = cocoa.send(cocoa.send(cocoa.classOf('CWWiFiClient'), 'sharedWiFiClient'), 'interface')
		const of = (key: string) =>
			Number(cocoa.textOf(cocoa.send(cocoa.send(link, 'valueForKey:', cocoa.nsString(key)), 'description')))
		// Off, or joined to nothing, a Mac's Wi-Fi says a signal of 0.
		return of('rssiValue') < 0
			? [
					{ name: 'wifi.signal', value: of('rssiValue'), unit: 'dB[mW]' },
					{ name: 'wifi.noise', value: of('noiseMeasurement'), unit: 'dB[mW]' },
					{ name: 'wifi.rate', value: of('transmitRate'), unit: 'Mbit/s' },
				]
			: []
	}
	/** Each battery of what is joined to the Mac (a mouse, a keyboard, headphones), by the name it goes by, as `pmset -g accps` lists them; each with whether it is charging, earbuds also by bud and case, and whether each bud is in an ear where a pair of their model is heard near (`earbudsNear`) saying the levels macOS has for them: the strongest such, which with two pairs of one model and like levels near may be the other. */
	const accessories = () => {
		type Source = ReturnType<typeof cocoa.send>
		const of = (source: Source, key: string) =>
			cocoa.textOf(cocoa.send(cocoa.send(source, 'objectForKey:', cocoa.nsString(key)), 'description'))
		const battery = (source: Source, name: string): Found[] => {
			const value = (Number(of(source, 'Current Capacity')) * 100) / Number(of(source, 'Max Capacity'))
			const parts = cocoa.send(source, 'objectForKey:', cocoa.nsString('Combined Parts'))
			return Number.isNaN(value)
				? []
				: [
						{ name: `battery.${name}`, value, unit: '%' },
						{ name: `battery.${name}.charging`, value: Number(of(source, 'Is Charging')) },
						...R.times(Number(cocoa.send(parts, 'count') ?? 0), (i) => {
							const part = cocoa.send(parts, 'objectAtIndex:', i)
							return battery(part, `${name}.${of(part, 'Part Identifier').toLowerCase()}`)
						}).flat(),
					]
		}
		// 4 is the kind of power source that is an accessory, in Apple's open-source IOPSKeysPrivate.h.
		const sources = cocoa.send(io.IOPSCopyPowerSourcesByType(4), 'autorelease')
		const list = cocoa.send(io.IOPSCopyPowerSourcesList(sources), 'autorelease')
		const all = R.times(Number(cocoa.send(list, 'count') ?? 0), (i) =>
			io.IOPSGetPowerSourceDescription(sources, cocoa.send(list, 'objectAtIndex:', i)),
		)
		// Earbuds apart (one in its case) are a source each, the case's under a name of its own: each goes by a bud's name, as when they are one.
		const buds = new Map(
			all
				.filter((x) => ['Left', 'Right'].includes(of(x, 'Part Identifier')))
				.map((x) => [of(x, 'Group Identifier'), of(x, 'Name')]),
		)
		const parted = all.map((source) => {
			const part = of(source, 'Part Identifier').toLowerCase()
			const name = slug(buds.get(of(source, 'Group Identifier')) ?? of(source, 'Name'))
			// A whole pair is one source, its part "Combined".
			return { source, part, name, sides: SIDES.filter((side) => part === side || part === 'combined') }
		})
		const heard = earbuds.heard(parted.flatMap(({ name, sides }) => sides.map((side) => `battery.${name}.${side}`)))
		return parted.flatMap(({ source, part, name, sides }) => {
			const levels = battery(source, ['left', 'right', 'case'].includes(part) ? `${name}.${part}` : name)
			const level = (side: string) => Number(levels.find((x) => x.name === `battery.${name}.${side}`)?.value)
			// A pair says its levels in tenths: one that says other than macOS does of these is another pair.
			const pair = heard.find(
				(said) =>
					said.model === Number(of(source, 'Product ID')) &&
					sides.every((side) => !(Math.abs((said[side].level ?? level(side)) - level(side)) > LEVEL_STEP)),
			)
			return [
				...levels,
				...sides
					.filter((side) => pair?.[side].level !== undefined)
					.map((side) => ({ name: `battery.${name}.${side}.worn`, value: Number(pair?.[side].worn) })),
			]
		})
	}
	const [hinged, bright, linked] = (['lid', 'brightness', 'wifi'] as const).map((head) => ask(head).due)
	const read = () => [
		...(hinged?.() ? lid() : []),
		...numbered([...(bright?.() ? brightness() : []), ...(joined.due() ? accessories() : [])]),
		...(linked?.() ? wifi() : []),
	]
	const settle = async () => {
		if (joined.wanted) await earbuds.settle(() => cocoa.pooled(accessories).map(({ name }) => name))
	}
	const close = () => {
		earbuds.close()
		if (hinge) io.IOHIDDeviceClose(hinge, 0)
		io.IOHIDManagerClose(hinges, 0)
		for (const object of [hingeSet, hinges]) if (object) cocoa.send(object, 'release')
		for (const library of [iokit, graphics, services]) library.close()
	}
	return { read, settle, close }
}

/** Reads each of `SENSORS` that is asked for by name: a sensor's name is known before it is read. */
const sensed = (cocoa: Objc, ask: Asker) => {
	const iokit = dlopen('/System/Library/Frameworks/IOKit.framework/IOKit', {
		IOHIDEventSystemClientCreate: { args: [FFIType.ptr], returns: FFIType.ptr },
		IOHIDEventSystemClientSetMatching: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
		IOHIDEventSystemClientCopyServices: { args: [FFIType.ptr], returns: FFIType.ptr },
		IOHIDServiceClientCopyProperty: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
		IOHIDServiceClientGetRegistryID: { args: [FFIType.ptr], returns: FFIType.ptr },
		IOHIDServiceClientCopyEvent: { args: [FFIType.ptr, FFIType.i64, FFIType.i32, FFIType.i64], returns: FFIType.ptr },
		IOHIDEventGetFloatValue: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.f64 },
	})
	const { symbols: io } = iokit
	type Id = Parameters<typeof cocoa.textOf>[0]
	const described = (object: Id) => cocoa.textOf(cocoa.send(object, 'description'))
	const clients = SENSORS.map((sensor) => {
		const client = io.IOHIDEventSystemClientCreate(null)
		const matching = `<dict><key>PrimaryUsagePage</key><integer>${sensor.page}</integer><key>PrimaryUsage</key><integer>${sensor.usage}</integer></dict>`
		io.IOHIDEventSystemClientSetMatching(client, cocoa.plist(matching))
		return { ...sensor, client, due: ask(sensor.kind).due }
	})
	const read = () =>
		clients.flatMap(({ kind, unit, type, labeled, client, due }) => {
			if (!due()) return []
			const services = io.IOHIDEventSystemClientCopyServices(client)
			const listed = R.times(Number(cocoa.send(services, 'count') ?? 0), (i) => {
				const service = cocoa.send(services, 'objectAtIndex:', i)
				const label = cocoa.textOf(
					cocoa.send(io.IOHIDServiceClientCopyProperty(service, cocoa.nsString('Product')), 'autorelease'),
				)
				const id = Number(described(io.IOHIDServiceClientGetRegistryID(service)))
				return { service, id, name: [kind, labeled && slug(label)].filter(Boolean).join('.') }
			})
			// Several sensors share a name; the registry's order numbers them the same way at every pass.
			const found = numbered(listed.toSorted((a, b) => a.id - b.id))
				.filter(({ name }) => ask.wants(name))
				.flatMap(({ service, name }) =>
					timed(() => {
						const event = io.IOHIDServiceClientCopyEvent(service, type, 0, 0)
						// Four decimals: a sensor counts in 65536ths, where 32.8 reads 32.79998779296875.
						const value = event ? Number(io.IOHIDEventGetFloatValue(event, type * 2 ** 16).toFixed(4)) : NaN
						if (event) cocoa.send(event, 'release')
						return [{ name, value, unit }]
					}),
				)
			cocoa.send(services, 'release')
			// A sensor with nothing behind it answers far below what any temperature can be (-9201 °C, measured).
			return found.filter(({ value }) => typeof value === 'number' && value > ABSOLUTE_ZERO_C)
		})
	const close = () => {
		for (const { client } of clients) cocoa.send(client, 'release')
		iokit.close()
	}
	return Object.assign(read, { close })
}

/** Reads a Mac's signals: every temperature sensor and the light sensor, each fan, how hard heat presses, its battery's state, wear and the power it draws, its `body`, and the bytes it has moved (`macTraffic`). One pass took 140 ms on an M4 MacBook Pro, the first 660 (measured). */
export const macSignals = (ask: Asker) => {
	const cocoa = objc(['IOKit', 'CoreWLAN', 'CoreBluetooth'])
	// Pooled, as each pass is: outside a pool, what macOS makes for these is never freed.
	const [bodily, traffic, sensors] = cocoa.pooled(
		() => [body(cocoa, ask), macTraffic(cocoa, ask), sensed(cocoa, ask)] as const,
	)
	const [heat, fanned, powered] = [
		ask('thermal').due,
		ask('fan').due,
		ask('battery', 'charging', 'plugged', 'power').due,
	]
	const iokit = dlopen('/System/Library/Frameworks/IOKit.framework/IOKit', {
		IOServiceOpen: { args: [FFIType.u32, FFIType.u32, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
		IOConnectCallStructMethod: {
			args: [FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr],
			returns: FFIType.i32,
		},
		IOServiceMatching: { args: [FFIType.ptr], returns: FFIType.ptr },
		IOServiceGetMatchingService: { args: [FFIType.u32, FFIType.ptr], returns: FFIType.u32 },
		IORegistryEntryCreateCFProperties: {
			args: [FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.u32],
			returns: FFIType.i32,
		},
		IOServiceClose: { args: [FFIType.u32], returns: FFIType.i32 },
		IOObjectRelease: { args: [FFIType.u32], returns: FFIType.i32 },
	})
	const { symbols: io } = iokit
	const described = (object: Parameters<typeof cocoa.textOf>[0]) => cocoa.textOf(cocoa.send(object, 'description'))
	const battery = io.IOServiceGetMatchingService(0, io.IOServiceMatching(cstring('AppleSmartBattery')))

	const mach = dlopen('/usr/lib/libSystem.B.dylib', { task_self_trap: { args: [], returns: FFIType.u32 } })
	const controller = new Uint32Array(1)
	const chip = io.IOServiceGetMatchingService(0, io.IOServiceMatching(cstring('AppleSMC')))
	io.IOServiceOpen(chip, mach.symbols.task_self_trap(), 0, ptr(controller))
	/** Asks the Mac's controller (SMC) one thing of a four-letter `key`: `SMC.info`, or `SMC.read` of `size` bytes. */
	const smc = (key: string, question: number, size = 0) => {
		const [request, reply] = [new Uint8Array(SMC.bytes), new Uint8Array(SMC.bytes)]
		const [asked, answer] = [new DataView(request.buffer), new DataView(reply.buffer)]
		asked.setUint32(0, Buffer.from(key).readUInt32BE(0), true)
		asked.setUint32(SMC.size, size, true)
		asked.setUint8(SMC.question, question)
		const length = new BigUint64Array([BigInt(SMC.bytes)])
		const failed = io.IOConnectCallStructMethod(
			controller[0] ?? 0,
			SMC.call,
			ptr(request),
			SMC.bytes,
			ptr(reply),
			ptr(length),
		)
		return failed || answer.getUint8(SMC.result) ? undefined : answer
	}
	/** Each fan's speed, where the controller counts fans and gives a speed as a float, as Apple silicon does (measured: M4 Pro, one fan). */
	const fans = () =>
		R.range(0, smc('FNum', SMC.read, 1)?.getUint8(SMC.data) ?? 0).flatMap((fan) => {
			const key = `F${fan}Ac`
			const size = smc(key, SMC.info)?.getUint32(SMC.size, true)
			const speed = size === 4 ? smc(key, SMC.read, size)?.getFloat32(SMC.data, true) : undefined
			return speed === undefined ? [] : { name: `fan.${fan + 1}`, value: Math.round(speed), unit: '/min' }
		})

	const power = () => {
		if (!battery) return []
		const out = new BigUint64Array(1)
		if (io.IORegistryEntryCreateCFProperties(battery, ptr(out), null, 0) !== 0) return []
		const state = cocoa.send(out[0] ?? 0n, 'autorelease')
		const part = (key: string, of = state) => cocoa.send(of, 'objectForKey:', cocoa.nsString(key))
		/** A number as the registry prints it: a negative one comes as its 64-bit two's complement. */
		const number = (key: string, of = state) => {
			const text = described(part(key, of))
			return /^-?\d+$/.test(text) ? Number(BigInt.asIntN(64, BigInt(text))) : undefined
		}
		const [charge, full, milliVolts, milliAmps, minutes] = (
			['CurrentCapacity', 'MaxCapacity', 'Voltage', 'Amperage', 'TimeRemaining'] as const
		).map((key) => number(key))
		const [made, holds] = (['DesignCapacity', 'AppleRawMaxCapacity'] as const).map((key) =>
			number(key, part('BatteryData')),
		)
		const [drawn, taken] = (['SystemLoad', 'SystemPowerIn'] as const).map((key) =>
			number(key, part('PowerTelemetryData')),
		)
		const some = (name: string, value: number | undefined, unit?: string): Found[] =>
			value === undefined || Number.isNaN(value) ? [] : [{ name, value, ...(unit && { unit }) }]
		const per = (value: number | undefined, by: number | undefined) =>
			value === undefined || !by ? undefined : value / by
		return [
			...some('battery', per((charge ?? NaN) * 100, full), '%'),
			{ name: 'charging', value: number('IsCharging') === 1 },
			{ name: 'plugged', value: number('ExternalConnected') === 1 },
			...some('battery.health', per((holds ?? NaN) * 100, made), '%'),
			...some('battery.cycles', number('CycleCount')),
			...some('battery.voltage', per(milliVolts, 1000), 'V'),
			...some('battery.current', per(milliAmps, 1000), 'A'),
			...some('battery.remaining', minutes === NO_ESTIMATE ? undefined : minutes, 'min'),
			...some('power', per(drawn, 1000), 'W'),
			...some('power.in', per(taken, 1000), 'W'),
		]
	}

	const read = async () => {
		await bodily.settle()
		return cocoa.pooled(() => [
			...sensors(),
			...timed(() => [
				...(heat() ? [{ name: 'thermal', value: thermal(cocoa) }] : []),
				...(fanned() ? fans() : []),
				...(powered() ? power() : []),
				...bodily.read(),
				...traffic(),
			]),
		])
	}
	const close = () => {
		for (const part of [bodily, traffic, sensors]) part.close()
		if (controller[0]) io.IOServiceClose(controller[0])
		for (const object of [chip, battery]) if (object) io.IOObjectRelease(object)
		for (const library of [iokit, mach]) library.close()
		cocoa.close()
	}
	return Object.assign(read, { close })
}
