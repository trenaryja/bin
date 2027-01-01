import { FFIType, JSCallback, type Pointer, toArrayBuffer } from 'bun:ffi'
import type { Objc } from './objc'

type Bud = { level?: number; charging: boolean; worn: boolean }
export type Earbuds = { model: number; rssi: number; left: Bud; right: Bud }

/**
 * How long a pair last heard counts as near.
 * - Two pairs near a Mac, one joined to it, each spoke every 1.3 to 1.4 s, 2.4 at longest (measured over 10 s): four missed in a row is gone.
 */
const HEARD_MS = 10_000
/** `CBManagerStatePoweredOn`: Bluetooth is on and this app may use it. */
const ON = 5

/** What a broadcast of Apple's earbuds says of its pair, `said` from after Apple's id, laid out as `Sensors.java`'s `listen` tells; anything else -> undefined. A bud whose level it doesn't know has none. */
export const parseEarbuds = (said: Uint8Array, rssi: number): Earbuds | undefined => {
	const [kind, length, , modelLow = 0, modelHigh = 0, state = 0, levels = 0, rest = 0] = said
	if (kind !== 7 || length !== 0x19 || said.length < 8) return
	const inCase = (state & 0x40) !== 0
	const bud = (first: boolean): Bud => {
		const tenths = (levels >> (first ? 0 : 4)) & 0xf
		return {
			...(tenths <= 10 && { level: tenths * 10 }),
			charging: ((rest >> (first ? 4 : 5)) & 1) === 1,
			worn: ((state >> (first === inCase ? 3 : 1)) & 1) === 1,
		}
	}
	const firstIsLeft = (state & 0x20) !== 0
	return { model: (modelHigh << 8) | modelLow, rssi, left: bud(firstIsLeft), right: bud(!firstIsLeft) }
}

/**
 * Starts hearing Apple's earbuds near a Mac, which say in a broadcast what macOS tells no other program: whether each bud is in an ear.
 * - Only as macOS's app "hwio" (`isApp`): macOS ends a program that listens with no app to ask leave for. Asked once; refused, nothing is heard.
 * - What macOS calls back runs on this thread, in the returned read: no other thread touches what was heard.
 * @returns a read of each pair heard within `HEARD_MS`, by the product id macOS knows its model by, strongest first; its `close` stops the scan
 */
export const earbudsNear = (cocoa: Objc) => {
	const heard = new Map<string, { said: Earbuds; atMs: number }>()
	const pointers = [FFIType.ptr, FFIType.ptr, FFIType.ptr] as const
	const listen = new JSCallback(
		(_self: Pointer, _selector: Pointer, central: Pointer | null) => {
			if (Number(cocoa.send(central, 'state') ?? 0) !== ON) return
			// Every broadcast, not each pair's first: a bud taken out says so in a later one.
			const every = cocoa.plist('<dict><key>kCBScanOptionAllowDuplicates</key><true/></dict>')
			cocoa.sendAll(central, 'scanForPeripheralsWithServices:options:', null, every)
		},
		{ args: [...pointers], returns: FFIType.void },
	)
	const found = new JSCallback(
		(...called: (Pointer | null)[]) => {
			// After the object called, the selector and the manager.
			const [peripheral = null, data = null, rssi = null] = called.slice(3)
			const made = cocoa.send(data, 'objectForKey:', cocoa.nsString('kCBAdvDataManufacturerData'))
			const [bytes, length] = [made && cocoa.send(made, 'bytes'), Number((made && cocoa.send(made, 'length')) ?? 0)]
			// Its first two bytes are the maker's id, Apple's 0x004C low byte first.
			const all = bytes && length > 2 ? new Uint8Array(toArrayBuffer(bytes, 0, length)) : undefined
			const said =
				all?.[0] === 0x4c &&
				all[1] === 0 &&
				parseEarbuds(all.subarray(2), Number(BigInt.asIntN(32, BigInt(Number(cocoa.send(rssi, 'intValue') ?? 0)))))
			if (said)
				heard.set(cocoa.textOf(cocoa.send(cocoa.send(peripheral, 'identifier'), 'UUIDString')), {
					said,
					atMs: Date.now(),
				})
		},
		{ args: [...pointers, ...pointers], returns: FFIType.void },
	)
	const delegate = cocoa.objectOf({
		'centralManagerDidUpdateState:': { types: 'v@:@', run: listen },
		'centralManager:didDiscoverPeripheral:advertisementData:RSSI:': { types: 'v@:@@@@', run: found },
	})
	const central = cocoa.sendAll(
		cocoa.send(cocoa.classOf('CBCentralManager'), 'alloc'),
		'initWithDelegate:queue:options:',
		delegate,
	)
	const read = () => {
		cocoa.turn()
		for (const [id, { atMs }] of heard) if (Date.now() - atMs > HEARD_MS) heard.delete(id)
		return heard
			.values()
			.map(({ said }) => said)
			.toArray()
			.toSorted((a, b) => b.rssi - a.rssi)
	}
	const close = () => {
		// Asked to stop while Bluetooth is off or refused, CoreBluetooth complains.
		if (Number(cocoa.send(central, 'state') ?? 0) === ON) cocoa.send(central, 'stopScan')
		// Before what it calls is freed: a call already waiting for this thread then goes nowhere.
		cocoa.send(central, 'setDelegate:', null)
		for (const object of [central, delegate]) cocoa.send(object, 'release')
		for (const callback of [listen, found]) callback.close()
	}
	return Object.assign(read, { close })
}
