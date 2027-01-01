import { dlopen, FFIType, ptr } from 'bun:ffi'
import * as R from 'remeda'
import { cstring, type Objc } from './objc'
import { type Asker, moved } from './signals'

/** `sysctl`'s names for the kernel's count of network interfaces and for one's numbers, by `net/if_mib.h` and `sys/socket.h`: CTL_NET, PF_LINK, NETLINK_GENERIC, then IFMIB_SYSTEM and IFMIB_IFCOUNT, or IFMIB_IFDATA, the interface and IFDATA_GENERAL. */
const MIB = { count: [4, 18, 0, 1, 1], of: (index: number) => [4, 18, 0, 2, index, 1] } as const
/** Where an interface's numbers (`struct ifmibdata`, packed to 4 bytes) hold its name's 16 bytes and the bytes it received and sent, each 64 bits. */
const IF = { bytes: 180, name: 16, received: 116, sent: 124 } as const

/**
 * Reads the bytes a Mac has moved since it started: over each network interface, and to and from each disk; only those that have moved any.
 * - The kernel's 64-bit counts: the ones `getifaddrs` and the interface list give other programs wrap at 4 GB and are rounded to 1024 (measured).
 * - One pass of 47 interfaces and 6 disks took 1 ms on an M4 MacBook Pro (measured).
 * @returns a read of them, until its `close`
 */
export const macTraffic = (cocoa: Objc, ask: Asker) => {
	const system = dlopen('/usr/lib/libSystem.B.dylib', {
		sysctl: {
			args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64],
			returns: FFIType.i32,
		},
	})
	const iokit = dlopen('/System/Library/Frameworks/IOKit.framework/IOKit', {
		IOServiceMatching: { args: [FFIType.ptr], returns: FFIType.ptr },
		IOServiceGetMatchingServices: { args: [FFIType.u32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
		IOIteratorNext: { args: [FFIType.u32], returns: FFIType.u32 },
		IOObjectRelease: { args: [FFIType.u32], returns: FFIType.i32 },
		IORegistryEntryCreateCFProperty: {
			args: [FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.u32],
			returns: FFIType.ptr,
		},
		IORegistryEntrySearchCFProperty: {
			args: [FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u32],
			returns: FFIType.ptr,
		},
	})
	const { symbols: io } = iokit
	const sysctl = (names: readonly number[], into: Uint8Array) =>
		system.symbols.sysctl(
			ptr(new Int32Array(names)),
			names.length,
			ptr(into),
			ptr(new BigUint64Array([BigInt(into.length)])),
			null,
			0,
		) === 0
	const network = () => {
		const count = new Uint8Array(4)
		sysctl(MIB.count, count)
		return R.range(1, new DataView(count.buffer).getInt32(0, true) + 1).flatMap((index) => {
			const numbers = new Uint8Array(IF.bytes)
			if (!sysctl(MIB.of(index), numbers)) return []
			const name = new TextDecoder().decode(numbers.subarray(0, numbers.indexOf(0)))
			const bytes = [IF.received, IF.sent].map((at) => Number(new DataView(numbers.buffer).getBigUint64(at, true)))
			return moved(`network.${name}`, ['received', 'sent'], bytes)
		})
	}
	const disks = () => {
		const iterator = new Uint32Array(1)
		io.IOServiceGetMatchingServices(0, io.IOServiceMatching(cstring('IOBlockStorageDriver')), ptr(iterator))
		const drivers = [
			...R.takeWhile(
				Array.from({ length: 1 << 10 }, () => io.IOIteratorNext(iterator[0] ?? 0)),
				Boolean,
			),
		]
		io.IOObjectRelease(iterator[0] ?? 0)
		return drivers.flatMap((driver) => {
			const stats = cocoa.send(
				io.IORegistryEntryCreateCFProperty(driver, cocoa.nsString('Statistics'), null, 0),
				'autorelease',
			)
			// 1 is kIORegistryIterateRecursively: a disk's name is on the media under its driver.
			const name = cocoa.textOf(
				cocoa.send(
					io.IORegistryEntrySearchCFProperty(driver, cstring('IOService'), cocoa.nsString('BSD Name'), null, 1),
					'autorelease',
				),
			)
			const bytes = ['Bytes (Read)', 'Bytes (Write)'].map((key) =>
				Number(cocoa.textOf(cocoa.send(cocoa.send(stats, 'objectForKey:', cocoa.nsString(key)), 'description'))),
			)
			io.IOObjectRelease(driver)
			return name ? moved(`disk.${name}`, ['read', 'written'], bytes) : []
		})
	}
	const [net, disk] = [ask('network').due, ask('disk').due]
	const read = () => [...(net() ? network() : []), ...(disk() ? disks() : [])]
	const close = () => {
		system.close()
		iokit.close()
	}
	return Object.assign(read, { close })
}
