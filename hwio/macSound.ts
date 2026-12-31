import { dlopen, FFIType } from 'bun:ffi'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import * as R from 'remeda'
import hearProgram from '../target/release/hwio-hear' with { type: 'file' }
import type { Source } from './computer'
import type { Objc } from './objc'

/** `kAudioObjectSystemObject`: what lists Core Audio's others. */
const SYSTEM = 1
/** `NSApplicationActivationPolicyProhibited`: a service, with no window or menu. */
const NEVER_SHOWN = 2
/** How soon a process an app starts is heard too. Reading the list takes 14 µs (measured). */
const FOLLOW_MS = 100

/** A property's four letters (`<CoreAudio/AudioHardware.h>`) as Core Audio takes them. */
const four = (letters: string) => Buffer.from(letters).readUInt32BE()
const address = (property: string, scope = 'glob') => new Uint32Array([four(property), four(scope), 0])

/** What hwio names a tap by: what it hears, and the process it ends with. */
const TAP_NAME = /^hwio .+ \((\d+)\)$/

/** The 64-bit float a property's numbers begin with. */
const float = (values: Uint32Array) =>
	new DataView(values.buffer, values.byteOffset, values.byteLength).getFloat64(0, true)

const isRunning = (pid: number) => {
	try {
		return process.kill(pid, 0)
	} catch {
		return false
	}
}

/**
 * A Mac's sound, read by `hear.rs`: its mics, and what it plays, whole or one app of it, through a Core Audio process tap.
 * - macOS has no taps before 14.2: there it lists nothing it plays.
 * - The reader makes the device a tap is read through, privately: no other program sees it, and it ends with the reader.
 */
export const macSound = ({ send, classOf, textOf, nsString, plist, pooled }: Objc) => {
	const { symbols: libc } = dlopen('/usr/lib/libSystem.B.dylib', {
		responsibility_get_pid_responsible_for_pid: { args: [FFIType.i32], returns: FFIType.i32 },
	})
	const { symbols: audio } = dlopen('/System/Library/Frameworks/CoreAudio.framework/CoreAudio', {
		AudioObjectGetPropertyDataSize: {
			args: [FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr],
			returns: FFIType.i32,
		},
		AudioObjectGetPropertyData: {
			args: [FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr],
			returns: FFIType.i32,
		},
		AudioObjectSetPropertyData: {
			args: [FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr],
			returns: FFIType.i32,
		},
		AudioHardwareCreateProcessTap: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
		AudioHardwareDestroyProcessTap: { args: [FFIType.u32], returns: FFIType.i32 },
	})
	/** What a property holds, as 32-bit numbers; none when Core Audio doesn't answer. */
	const get = (object: number, property: string, scope?: string) => {
		const size = new Uint32Array(1)
		audio.AudioObjectGetPropertyDataSize(object, address(property, scope), 0, null, size)
		const values = new Uint32Array((size[0] ?? 0) / Uint32Array.BYTES_PER_ELEMENT)
		const code = audio.AudioObjectGetPropertyData(object, address(property, scope), 0, null, size, values)
		return code === 0 ? values : new Uint32Array()
	}
	const integers = (values: readonly number[]) =>
		plist(`<array>${values.map((value) => `<integer>${value}</integer>`).join('')}</array>`)
	const text = (object: number, property: string) => {
		const [low = 0, high = 0] = get(object, property)
		return textOf(send((BigInt(high) << 32n) | BigInt(low), 'autorelease'))
	}
	/** The app that answers for a Core Audio process, as a browser plays from a helper; undefined for a service or a part of macOS. */
	const appOf = (audioProcess: number) => {
		const [pid = 0] = get(audioProcess, 'ppid')
		const responsible = libc.responsibility_get_pid_responsible_for_pid(pid)
		const app = send(classOf('NSRunningApplication'), 'runningApplicationWithProcessIdentifier:', responsible)
		if (!app || Number(send(app, 'activationPolicy')) === NEVER_SHOWN) return
		const path = textOf(send(send(app, 'bundleURL'), 'path'))
		const input = textOf(send(app, 'bundleIdentifier'))
		if (!input || path.startsWith('/System/Library/')) return
		return { input, label: textOf(send(app, 'localizedName')) }
	}
	const processesOf = (app: string) => [...get(SYSTEM, 'prs#')].filter((process) => appOf(process)?.input === app)
	/** Takes away the taps a hwio that was killed left in the system. */
	const sweep = () => {
		for (const tap of get(SYSTEM, 'tps#')) {
			const pid = TAP_NAME.exec(text(tap, 'lnam'))?.[1]
			if (pid !== undefined && !isRunning(Number(pid))) audio.AudioHardwareDestroyProcessTap(tap)
		}
	}
	/** The reader as a file macOS runs: a compiled hwio holds it inside itself. Renamed into place, as a copy written over one that runs would end it. */
	const reader = R.once(() => {
		const path = join(homedir(), '.cache/hwio/hwio-hear')
		mkdirSync(join(path, '..'), { recursive: true })
		const program = readFileSync(hearProgram)
		if (program.length === 0)
			throw new Error("this hwio was built without its sound reader: build it with Rust's cargo installed")
		writeFileSync(`${path}.${process.pid}`, program, { mode: 0o755 })
		renameSync(`${path}.${process.pid}`, path)
		return path
	})
	/** `device`'s input until `close`, as `hear.rs` writes it from `start` on. */
	const hear = (device: string, start: number) => {
		const hearing = Bun.spawn([reader(), device, String(start)], { stdin: 'ignore', stdout: 'pipe', stderr: 'inherit' })
		return { stdin: hearing.stdout, close: () => hearing.kill() }
	}
	return {
		/** A mic by the id macOS knows it by, the default one with none: its `channels` at its `rate`. */
		mic: (uid: string | undefined, start: number) => {
			const [fallback = 0] = get(SYSTEM, 'dIn ')
			const mic = uid ? pooled(() => [...get(SYSTEM, 'dev#')].find((device) => text(device, 'uid ') === uid)) : fallback
			if (!mic) throw new Error(`this Mac has no mic ${uid ?? ''}`.trim())
			// An `AudioBufferList`: a count, then each buffer's channels, four numbers apart.
			const [buffers = 0, , ...layout] = get(mic, 'slay', 'inpt')
			return {
				rate: float(get(mic, 'nsrt')),
				channels: R.sum(R.range(0, buffers).map((i) => layout[i * 4] ?? 0)),
				...hear(
					pooled(() => text(mic, 'uid ')),
					start,
				),
			}
		},
		/** All of it, then each app that has opened the Mac's sound since it started; nothing where macOS has no taps. */
		sources: () =>
			pooled((): Source[] =>
				classOf('CATapDescription')
					? [
							{ kind: 'sound', input: '', label: 'everything it plays' },
							...R.uniqueBy([...get(SYSTEM, 'prs#')].map(appOf).filter(R.isDefined), (app) => app.input).map((app) => ({
								kind: 'sound' as const,
								...app,
								id: app.input,
							})),
						]
					: [],
			),
		/** What `app` plays, all the Mac does when '', in stereo at `rate`. Its processes come and go meanwhile, each heard within `FOLLOW_MS`. */
		open: (app: string, start: number) => {
			pooled(sweep)
			const name = `hwio ${app || 'sound'} (${process.pid})`
			let listed = get(SYSTEM, 'prs#')
			const { about, tap } = pooled(() => {
				const init = app ? 'initStereoMixdownOfProcesses:' : 'initStereoGlobalTapButExcludeProcesses:'
				const asked = send(send(classOf('CATapDescription'), 'alloc'), init, integers(app ? processesOf(app) : []))
				send(asked, 'setName:', nsString(name))
				send(asked, 'setPrivate:', 0)
				const id = new Uint32Array(1)
				const code = audio.AudioHardwareCreateProcessTap(asked, id)
				if (code !== 0 || !id[0])
					throw new Error(`macOS lets hwio hear nothing this Mac plays (Core Audio error ${code})`)
				return { about: asked, tap: id[0] }
			})
			const follow = () => {
				const now = get(SYSTEM, 'prs#')
				if (R.isDeepEqual(now, listed)) return
				listed = now
				pooled(() => send(about, 'setProcesses:', integers(processesOf(app))))
				audio.AudioObjectSetPropertyData(tap, address('tdsc'), 0, null, 8, new BigUint64Array([BigInt(about ?? 0)]))
			}
			const following = app ? setInterval(follow, FOLLOW_MS) : undefined
			const end = () => {
				clearInterval(following)
				audio.AudioHardwareDestroyProcessTap(tap)
				send(about, 'release')
			}
			try {
				const uid = pooled(() => textOf(send(send(about, 'UUID'), 'UUIDString')))
				const taps = `<array><dict><key>uid</key><string>${uid}</string><key>drift</key><true/></dict></array>`
				const parts = `<key>uid</key><string>${name}</string><key>name</key><string>${name}</string><key>private</key><true/><key>taps</key>${taps}`
				const heard = hear(`<dict>${parts}</dict>`, start)
				const close = () => {
					heard.close()
					end()
				}
				return { rate: float(get(tap, 'tfmt')), channels: 2, ...heard, close }
			} catch (error) {
				end()
				throw error
			}
		},
	}
}
