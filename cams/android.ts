import { messageOf } from '@trenaryja/config'
import { $ } from 'bun'
import { existsSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
// Built by build.ts from server/ (`bun run build`); embedded in the compiled binary.
import serverJar from '../target/android/cams-server.jar' with { type: 'file' }
import { adb$, adbEnv, resolvePhone } from './adb'
import { CLOCK_EVERY_MS, type ClockOffset, clockPings } from './clock'
import { type Refusal, refusedSetting } from './controls'
import { fallbackStreams, PhoneCameras, SERVER, staleJars, type Stream, type StreamOptions } from './core'
import { displayOf } from './display'
import type { Log } from './log'
import { MEMORY_COMMAND, parseMemory } from './memory'
import { parseHealth } from './status'

/** Each run's own copies on the phone, named by its id: one run's cleanup never deletes the jars another run restarts from. */
const deviceJars = (id: string) => [`/data/local/tmp/cams-${id}.jar`, `/data/local/tmp/cams-${id}-scrcpy.jar`] as const

/** A random 8-hex-digit id: names one run's jars and sockets on the phone. */
const runId = () => crypto.getRandomValues(new Uint32Array(1))[0]?.toString(16).padStart(8, '0') ?? '0'

/** An error's message; a failed shell command's is what it printed to stderr (Bun's own says only "Failed with exit code 1"). */
const reason = (error: unknown) =>
	error instanceof $.ShellError ? error.stderr.toString().trim() || `exit ${error.exitCode}` : messageOf(error)

/** scrcpy's server jar, which `CamsServer` borrows its camera shims from: kept current by scrcpy's own releases. */
const scrcpyJar = () => {
	const bin = Bun.which('scrcpy')
	if (!bin) throw new Error('scrcpy not found — brew install scrcpy')
	const jar = join(dirname(realpathSync(bin)), '../share/scrcpy/scrcpy-server')
	if (!existsSync(jar)) throw new Error(`no scrcpy server jar at ${jar}`)
	return jar
}

/** Copies both jars to the phone; adb can't read the copy embedded in the compiled binary, so that one goes via tmp. */
const pushServer = async (serial: string, id: string, owned: readonly string[]) => {
	await sweepJars(serial, owned)
	const local = join(tmpdir(), 'cams-server.jar')
	await Bun.write(local, Bun.file(serverJar))
	const [server, scrcpy] = deviceJars(id)
	await adb$`adb -s ${serial} push ${local} ${server}`.quiet()
	await adb$`adb -s ${serial} push ${scrcpyJar()} ${scrcpy}`.quiet()
}

/** Whether both of run `id`'s jars are on the phone: another run's sweep can remove them under a runner that pushed once. */
const jarsPresent = async (serial: string, id: string) =>
	(await adb$`adb -s ${serial} shell ls ${deviceJars(id)}`.nothrow().quiet()).exitCode === 0

/** Pushes run `id`'s jars unless this runner already did and both are still there; `pushed` remembers the phones. */
const ensureServer = async (serial: string, id: string, owned: readonly string[], pushed: Set<string>) => {
	if (!pushed.has(serial) || !(await jarsPresent(serial, id))) await pushServer(serial, id, owned)
	pushed.add(serial)
}

/** Removes the jars a killed session left behind, never one a running server (this Mac's or another's) holds, nor one of `owned` (this process's runs, whose server may be down at this instant). */
const sweepJars = async (serial: string, owned: readonly string[]) => {
	const [listing, ps] = await Promise.all([
		adb$`adb -s ${serial} shell ls /data/local/tmp`.nothrow().quiet(),
		adb$`adb -s ${serial} shell ps -A -o ARGS`.nothrow().quiet(),
	])
	if (listing.exitCode !== 0 || ps.exitCode !== 0) return
	const running = ps
		.text()
		.split('\n')
		.map((line) => {
			const args = /app_process \/ \S+ (.*)$/.exec(line)?.[1]
			return args ? SERVER.parseArgs(args)?.scid : undefined
		})
		.filter((scid) => scid !== undefined)
	const stale = staleJars(
		listing
			.text()
			.split('\n')
			.map((file) => file.trim()),
		running,
		owned,
	)
	if (stale.length === 0) return
	await adb$`adb -s ${serial} shell rm -f ${stale.map((file) => `/data/local/tmp/${file}`)}`.nothrow().quiet()
}

const removeServer = (serial: string, id: string) =>
	adb$`adb -s ${serial} shell rm -f ${deviceJars(id)}`.nothrow().quiet()

/** Refuses a phone where another server (another `cams up`, this Mac or another) already streams any of `streams`: two servers evict each other's cameras in a loop (measured: both runs restart every few seconds and neither streams). `own` is this runner's id, whose dying predecessor may still be exiting. */
const assertFree = async (serial: string, streams: readonly Stream[], own: string) => {
	const ps = await adb$`adb -s ${serial} shell ps -A -o PID,STIME,ARGS`.nothrow().quiet()
	for (const line of ps.text().split('\n')) {
		const match = /^\s*(\d+)\s+(\S+)\s+app_process \/ (\S+) (.*)$/.exec(line)
		if (match?.[3] !== SERVER.main) continue
		const running = SERVER.parseArgs(match[4] ?? '')
		const clash = running?.streams.filter((stream) => streams.includes(stream))
		if (running && running.scid !== own && clash && clash.length > 0)
			throw new Error(
				`${clash.join(' + ')} already streaming from another \`cams up\` (since ${match[2]}, this Mac or another) — stop that one first; if it's gone, \`adb -s ${serial} shell kill ${match[1]}\``,
			)
	}
}

const serverCommand = (serial: string, id: string, args: string[]) => [
	'adb',
	'-s',
	serial,
	'shell',
	`CLASSPATH=${deviceJars(id).join(':')}`,
	...(process.env.CAMS_MAX_LOAD ? [`CAMS_MAX_LOAD=${process.env.CAMS_MAX_LOAD}`] : []),
	'app_process',
	'/',
	SERVER.main,
	...args,
]

/** The phone's cameras and which can stream at once, from the phone's own camera service. */
export const listCameras = async (serial: string) => {
	const id = runId()
	await pushServer(serial, id, [])
	try {
		const result = await adb$`${serverCommand(serial, id, SERVER.listArgs)}`.nothrow().quiet()
		if (result.exitCode !== 0) throw new Error(`camera list failed: ${result.stderr.toString().trim()}`)
		return PhoneCameras.parse(JSON.parse(result.stdout.toString().trim().split('\n').at(-1) ?? ''))
	} finally {
		await removeServer(serial, id)
	}
}

async function* lines(stream: ReadableStream<Uint8Array>) {
	const decoder = new TextDecoder()
	let rest = ''
	for await (const chunk of stream) {
		const parts = (rest + decoder.decode(chunk, { stream: true })).split('\n')
		rest = parts.pop() ?? ''
		for (const line of parts) yield line.trim()
	}
	if (rest.trim()) yield rest.trim()
}

/** A server run that ended: its last error line, exit code (`SERVER.exit` names the ones that change what comes next), and the streams a refusal named it was beside (`SERVER.refusedBeside`). */
class ServerExit extends Error {
	readonly code: number
	readonly beside?: Stream[]
	/** What the run chose before it exited, ready or not: what an `overloaded` exit steps down from. */
	readonly chosen: ReadonlyMap<Stream, Chosen>
	constructor(message: string, code: number, beside: Stream[] | undefined, chosen: ReadonlyMap<Stream, Chosen>) {
		super(message)
		this.code = code
		this.beside = beside
		this.chosen = chosen
	}
}

/** How long a server gets to exit after its stdin closes before adb is killed. */
const STOP_GRACE_MS = 2000

/** One server run: resolves once every stream is up; throws a `ServerExit` if it exits first, or `stopped` once `signal` aborts. Its clock is pinged (`clockPings`) once up, and every `CLOCK_EVERY_MS` until it exits. */
const launch = async (
	command: string[],
	log: Log,
	signal: AbortSignal,
	on: { refused: (refusal: Refusal) => void; display: (stream: string, off: boolean) => void },
) => {
	// An abort that landed during the awaits before this never reaches a listener added after it: the server would run with nothing left to stop it, and the next run would wait on it forever (seen: `cams on` hung behind a quick off/on).
	signal.throwIfAborted()
	const child = Bun.spawn(command, { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: adbEnv })
	let open = true
	/** Sends the server one stdin line (`setLine`, `SERVER.clock`); none once stdin is closing. */
	const send = (line: string) => {
		if (!open) return
		void child.stdin.write(`${line}\n`)
		void child.stdin.flush()
	}
	const clock = clockPings({ send, now: () => performance.now() })
	const pinging = setInterval(clock.round, CLOCK_EVERY_MS)
	void child.exited.finally(() => {
		open = false
		clearInterval(pinging)
	})
	/** Closing stdin ends the server on the phone; killing adb alone could leave it holding the cameras. */
	const stop = async () => {
		open = false
		clearInterval(pinging)
		await child.stdin.end()
		await Promise.race([child.exited, Bun.sleep(STOP_GRACE_MS)])
		child.kill()
	}
	const onAbort = () => void stop()
	signal.addEventListener('abort', onAbort, { once: true })
	// Until ready, stderr's last line is the error to throw.
	const errors: string[] = []
	// Logged as it comes too: a server waiting on a camera another app holds says so long before it's ready.
	let onError: Log = (line) => {
		errors.push(line)
		log(line)
	}
	const stderr = (async () => {
		for await (const line of lines(child.stderr)) {
			// A setting the camera can't do is no error of the run: logged, and forgotten so status shows what it does.
			const refusal = refusedSetting(line)
			if (refusal) {
				log(line)
				on.refused(refusal)
			} else if (line) onError(line)
		}
	})()
	const chosen = new Map<Stream, Chosen>()
	let beside: Stream[] | undefined
	// Read for the whole run: clock replies come after ready.
	const ready = Promise.withResolvers<boolean>()
	void (async () => {
		for await (const line of lines(child.stdout))
			if (line === SERVER.ready) ready.resolve(true)
			else if (!clock.heard(line)) {
				const display = displayOf(line)
				if (display) on.display(display.stream, display.off)
				const camera = SERVER.chosen(line)
				if (camera) chosen.set(camera.stream, camera)
				const route = SERVER.path(line)
				const was = route && chosen.get(route.stream)
				if (route && was) chosen.set(route.stream, { ...was, path: route.path, needs: route.needs })
				beside = SERVER.refusedBeside(line) ?? beside
				if (line) log(line)
			}
	})()
		.then(() => ready.resolve(false))
		.catch(ready.reject)
	if (!(await ready.promise)) {
		const [code] = await Promise.all([child.exited, stderr])
		signal.removeEventListener('abort', onAbort)
		if (signal.aborted) throw new Error('stopped')
		throw new ServerExit(errors.at(-1) ?? `phone server exited ${code}`, code, beside, chosen)
	}
	// Only the last line is kept: the one to report if the run dies.
	onError = (line) => {
		errors.splice(0, errors.length, line)
		log(line)
	}
	const exited = child.exited.finally(() => signal.removeEventListener('abort', onAbort))
	clock.round()
	return { chosen, exited, send, clock: clock.offset, lastError: () => errors.at(-1), beside: () => beside }
}

/** `serial`'s battery and heat (undefined on an Android without a thermal status, pre-10), and its memory against its camera HAL's (`parseMemory`), in one adb shell; undefined when the phone doesn't answer. */
export const phoneHealth = async (serial: string) => {
	const result =
		await adb$`adb -s ${serial} shell ${`dumpsys battery; dumpsys thermalservice | grep "Thermal Status"; ${MEMORY_COMMAND}`}`
			.nothrow()
			.quiet()
	return result.exitCode === 0 ? { health: parseHealth(result.text()), memory: parseMemory(result.text()) } : undefined
}

/** What a camera chose as it went live (`SERVER.chosen`), and the route its frames took to the encoder (`SERVER.path`). */
export type Chosen = Omit<NonNullable<ReturnType<typeof SERVER.chosen>>, 'stream'> &
	Partial<Omit<NonNullable<ReturnType<typeof SERVER.path>>, 'stream'>>

/** Where a group stands: each change goes to `onState` for every stream it runs. */
export type GroupState =
	| { state: 'starting' | 'stopped' }
	| { state: 'live'; serial: string; chosen: ReadonlyMap<Stream, Chosen> }
	| { state: 'display'; off: boolean }
	| { state: 'retrying'; error: string; retryInMs: number }
	| { state: 'failed'; error: string; beside?: Stream[] }

/** Restart pacing for a group that won't start or keeps dying: doubles from `first` up to `max`; the cap brings a phone back within half a minute of returning, which a home-security feed needs, without retrying every couple of seconds for hours. */
const RETRY_MS = { first: 2000, max: 30_000 }

/** Resolves once `previous` has, saying so when it takes past two stop graces. */
const settle = async (previous: Promise<void> | undefined, log: Log) => {
	const slow = setTimeout(() => log('the last run still has not stopped; the restart waits for it'), 2 * STOP_GRACE_MS)
	await previous
	clearTimeout(slow)
}

/**
 * A refused or overloaded run's next streams, undefined for any other error.
 * - Overloaded with a step down learned (`stepDown`): the same set, which climbs back once it holds (`recoverFeeds`).
 * - Otherwise those `fallbackStreams` keeps; the rest fail.
 */
const afterRefusal = (
	error: unknown,
	{
		streams,
		lastLive,
		log,
		onState,
	}: {
		streams: readonly Stream[]
		lastLive: readonly Stream[]
		log: Log
		onState: (streams: readonly Stream[], state: GroupState) => void
	},
	stepDown: (streams: readonly Stream[], chosen: ReadonlyMap<Stream, Chosen>, why: string) => boolean,
) => {
	if (!(error instanceof ServerExit)) return
	if (error.code !== SERVER.exit.unsupported && error.code !== SERVER.exit.overloaded) return
	if (error.code === SERVER.exit.overloaded && stepDown(streams, error.chosen, error.message)) return streams
	log(error.message)
	const kept = fallbackStreams(streams, lastLive)
	const failed = streams.filter((stream) => !kept.includes(stream))
	onState(failed, { state: 'failed', error: error.message, beside: error.beside })
	return kept
}

/** One phone's server process for one group (its cameras, its mic, its screen or the sound it plays), re-targetable while it runs: `set` restarts it with other streams, or stops it on none. Its id stays fixed for the runner's life, so OBS sources and viewers keep their address; each attempt resolves the phone anew, so a phone back on a new ip:port is found again. */
export const phoneGroup = ({
	phone,
	resolve,
	options,
	log,
	onState,
	onRefused,
	onOverloaded,
	owned,
}: {
	phone: string
	resolve: string
	/** Read at each start, so a change (`cams orient`) applies at the next `set`. */
	options: (streams: readonly Stream[]) => StreamOptions
	log: Log
	onState: (streams: readonly Stream[], state: GroupState) => void
	/** The camera refused a setting (`CONTROLS`) asked of `streams`. */
	onRefused: (streams: readonly Stream[], refusal: Refusal) => void
	/** The hardware couldn't run `streams` as `chosen` (`SERVER.exit.overloaded`): whether a step down was learned, so the next start asks for less; none left fails them. */
	onOverloaded: (streams: readonly Stream[], chosen: ReadonlyMap<Stream, Chosen>, why: string) => boolean
	/** Every runner's `id` in this process: a sweep by one spares the rest, whose servers may be down at that instant. */
	owned: () => readonly string[]
}) => {
	const scid = runId()
	const ports = new Map<Stream, number>()
	const live = new Set<Stream>()
	/** The live run's control line (`launch`'s `send`), while one is live. */
	let send: ((line: string) => void) | undefined
	/** The live run's clock on this Mac's (`clockOffset`), while one is live. */
	let clock: (() => ClockOffset | undefined) | undefined
	/** Serials the jars went to (a phone back on a new ip:port is a new serial): where `close` cleans up. */
	const pushed = new Set<string>()
	let current: { controller: AbortController; done: Promise<void> } | undefined
	/** The streams of the last run that went live: what to fall back to when the phone refuses a bigger set. */
	let lastLive: readonly Stream[] = []
	const forward = async (to: string, stream: Stream) => {
		const known = ports.get(stream)
		const target = `localabstract:${SERVER.socket(scid, stream)}`
		const printed = await adb$`adb -s ${to} forward tcp:${known ?? 0} ${target}`.quiet().text()
		if (known === undefined) ports.set(stream, Number(printed))
	}
	const run = async (requested: readonly Stream[], signal: AbortSignal) => {
		let streams = requested
		const aborted = new Promise<void>((done) => {
			signal.addEventListener('abort', () => done(), { once: true })
		})
		const stopped = () => signal.aborted
		// While it keeps failing, each distinct line is logged once, not once per retry.
		let seen = new Set<string>()
		const once: Log = (line) => {
			if (!seen.has(line)) log(line)
			seen.add(line)
		}
		const command = (to: string) => serverCommand(to, scid, SERVER.streamArgs(scid, options(streams), streams))
		let delay = RETRY_MS.first
		onState(streams, { state: 'starting' })
		while (!signal.aborted) {
			try {
				const serial = await resolvePhone(phone, resolve)
				await assertFree(serial, streams, scid)
				await ensureServer(serial, scid, owned(), pushed)
				for (const stream of streams) await forward(serial, stream)
				const running = streams
				const server = await launch(command(serial), once, signal, {
					refused: (refusal) => onRefused(running, refusal),
					display: (stream, off) => onState([stream], { state: 'display', off }),
				})
				for (const stream of streams) live.add(stream)
				send = server.send
				clock = server.clock
				lastLive = streams
				onState(streams, { state: 'live', serial, chosen: server.chosen })
				seen = new Set()
				delay = RETRY_MS.first
				const code = await Promise.race([server.exited, aborted])
				for (const stream of streams) live.delete(stream)
				send = undefined
				clock = undefined
				if (code === undefined) {
					await server.exited
					break
				}
				// Turned (`orient=follow`, or the screen's display turned): straight back up the new way round, no backoff.
				if (code === SERVER.exit.turned) {
					onState(streams, { state: 'starting' })
					continue
				}
				// Taken by another app: straight back up, where the server waits for the camera to come free.
				if (code === SERVER.exit.taken) {
					const error = server.lastError() ?? 'camera taken by another app'
					onState(streams, { state: 'retrying', error, retryInMs: 0 })
					continue
				}
				throw new ServerExit(server.lastError() ?? `phone server exited ${code}`, code, server.beside(), server.chosen)
			} catch (error) {
				if (stopped()) break
				// Refused or overloaded: back up straight away, a notch lower or without what it can't add.
				const next = afterRefusal(error, { streams, lastLive, log, onState }, onOverloaded)
				if (next) {
					if (next.length === 0) return
					streams = next
					onState(streams, { state: 'starting' })
					continue
				}
				once(reason(error))
				onState(streams, { state: 'retrying', error: reason(error), retryInMs: delay })
			}
			await Promise.race([Bun.sleep(delay), aborted])
			delay = Math.min(delay * 2, RETRY_MS.max)
		}
		onState(streams, { state: 'stopped' })
	}

	return {
		id: scid,
		/** Sends the live run a control line (`SERVER.zoom`); false with none live. */
		control: (line: string) => {
			send?.(line)
			return send !== undefined
		},
		/** The phone's clock on this Mac's, once the live run answered a ping; undefined otherwise. */
		clock: () => clock?.(),
		/** The local port carrying `stream`, while it streams. */
		port: (stream: Stream) => (live.has(stream) ? ports.get(stream) : undefined),
		/** Restarts with `streams` (stopping the last run first, so two never fight over a camera); none stops it. */
		set: (streams: readonly Stream[]) => {
			const previous = current
			previous?.controller.abort()
			const controller = new AbortController()
			const done = (async () => {
				await settle(previous?.done, log)
				if (streams.length > 0 && !controller.signal.aborted) await run(streams, controller.signal)
			})()
			current = { controller, done }
			return previous?.done ?? Promise.resolve()
		},
		/** Stops, then removes its forwards and jars from the phone. */
		close: async () => {
			current?.controller.abort()
			await current?.done
			for (const serial of pushed) {
				for (const port of ports.values()) await adb$`adb -s ${serial} forward --remove tcp:${port}`.nothrow().quiet()
				await removeServer(serial, scid)
			}
		},
	}
}
export type PhoneGroup = ReturnType<typeof phoneGroup>
