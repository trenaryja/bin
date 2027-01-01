import { messageOf } from '@trenaryja/config'
import { $ } from 'bun'
import events from 'node:events'
import { connect } from 'node:net'
import { addAbortSignal } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import * as R from 'remeda'
import { adb$, adbEnv, adbRun, adbText, backWithin, resolvePhone } from './adb'
import { CLOCK_EVERY_MS, clockPings } from './clock'
import { answersSetting, type Refusal, refusedSetting } from './controls'
import { fallbackStreams, groupOf, PhoneCameras, SERVER, type Stream } from './core'
import { displayOf } from './display'
import {
	type Chosen,
	type DeviceGroup,
	type Driver,
	endedWithin,
	graceAfter,
	type GroupArgs,
	type GroupState,
	pause,
	RETRY_MS,
	STOP_GRACE_MS,
} from './driver'
import { lines } from './lines'
import type { Log } from './log'
import {
	abortCause,
	ABORTED,
	assertFree,
	ensureServer,
	ownRun,
	removeServer,
	runId,
	serverCommand,
} from './phoneServer'
import { phoneSignals, sensorsAsked } from './phoneSignals'
import { sensorsRun } from './sensorsRun'
import { asker, poll } from './signals'
import { livePhotos, photoFrom } from './still'

/** An error's message; a failed shell command's is what it printed to stderr (Bun's own says only "Failed with exit code 1"). */
const reason = (error: unknown) =>
	error instanceof $.ShellError ? error.stderr.toString().trim() || `exit ${error.exitCode}` : messageOf(error)

/** The phone's cameras and which can stream at once, from the phone's own camera service. */
const listCameras = async (serial: string, runs: Set<string>) => {
	const run = await ownRun(serial, runs)
	const result = await adb$`${run.command(SERVER.listArgs)}`.nothrow().quiet().finally(run.end)
	if (result.exitCode !== 0) throw new Error(`camera list failed: ${result.stderr.toString().trim()}`)
	return PhoneCameras.parse(JSON.parse(result.stdout.toString().trim().split('\n').at(-1) ?? ''))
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

/** One server run: resolves once every stream is up; throws a `ServerExit` if it exits first, or `stopped` once `signal` aborts. Its clock is pinged (`clockPings`) once up, and every `CLOCK_EVERY_MS` until it exits. */
const launch = async (
	command: string[],
	log: Log,
	signal: AbortSignal,
	on: {
		refused: (stream: Stream, refusal: Refusal) => void
		display: (stream: string, off: boolean) => void
		settled: (stream: string) => void
		/** Why the run aborted (`abortCause`). */
		aborted: () => Promise<string>
	},
) => {
	// An abort that landed during the awaits before this never reaches a listener added after it: the server would run with nothing left to stop it, and the next run would wait on it forever (seen: `hwio on` hung behind a quick off/on).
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
	const photos = livePhotos(send)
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
		await endedWithin(child, STOP_GRACE_MS)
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
			const refused = refusedSetting(line)
			if (refused) {
				log(line)
				on.refused(refused.stream, refused.refusal)
			} else if (line) onError(line)
		}
	})()
	/** The run's exit code, once all it said is in `errors`, an abort's cause last. */
	const over = Promise.all([child.exited, stderr]).then(async ([code]) => {
		if (code === ABORTED) errors.push(await on.aborted())
		return code
	})
	const chosen = new Map<Stream, Chosen>()
	let beside: Stream[] | undefined
	// Read for the whole run: clock replies come after ready.
	const ready = Promise.withResolvers<boolean>()
	void (async () => {
		for await (const line of lines(child.stdout))
			if (line === SERVER.ready) ready.resolve(true)
			else if (!clock.heard(line) && !photos.heard(line)) {
				const display = displayOf(line)
				if (display) on.display(display.stream, display.off)
				const settled = SERVER.settled(line)
				if (settled) on.settled(settled)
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
		const code = await over
		signal.removeEventListener('abort', onAbort)
		if (signal.aborted) throw new Error('stopped')
		throw new ServerExit(errors.at(-1) ?? `phone server exited ${code}`, code, beside, chosen)
	}
	// Only the last line is kept: the one to report if the run dies.
	onError = (line) => {
		errors.splice(0, errors.length, line)
		log(line)
	}
	const exited = over.finally(() => signal.removeEventListener('abort', onAbort))
	void exited.then((code) => photos.ended(code ? errors.at(-1) : undefined))
	clock.round()
	return { chosen, exited, send, clock, photos, lastError: () => errors.at(-1), beside: () => beside }
}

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

/** Readies the phone at `serial` for run `id` of `streams`: refused where another server has one, its jars there, a local port forwarded to each stream (`ports`, kept from run to run). */
const readyServer = async (
	serial: string,
	{
		id,
		streams,
		ports,
		onStep,
		signal,
		...jars
	}: {
		id: string
		streams: readonly Stream[]
		ports: Map<Stream, number>
		onStep: (step: string) => void
		signal: AbortSignal
		owned: readonly string[]
		pushed: Set<string>
		cleanup: AbortSignal
	},
) => {
	onStep('checking what the phone streams already')
	await assertFree(serial, (stream) => streams.includes(stream), { own: id, signal })
	onStep("copying hwio's server to the phone")
	await ensureServer(serial, id, { ...jars, signal })
	onStep("forwarding the phone's ports")
	for (const stream of streams) {
		const known = ports.get(stream)
		const target = `localabstract:${SERVER.socket(id, stream)}`
		const printed = await adbText(['adb', '-s', serial, 'forward', `tcp:${known ?? 0}`, target], signal)
		if (known === undefined) ports.set(stream, Number(printed))
	}
	onStep("starting hwio's server on the phone")
}

/** What waits on the abstract socket `name` of the phone at `serial`, read to its end over a port forwarded for it alone. Once `signal` aborts it connects and leaves, which tells the phone to wait no longer. */
const readSocket = async (serial: string, name: string, signal: AbortSignal) => {
	const grace = graceAfter(signal)
	const port = (await adbText(['adb', '-s', serial, 'forward', 'tcp:0', `localabstract:${name}`], grace)).trim()
	try {
		const socket = connect(Number(port), '127.0.0.1')
		await events.once(socket, 'connect')
		return await buffer(addAbortSignal(signal, socket))
	} finally {
		await adbRun(['adb', '-s', serial, 'forward', '--remove', `tcp:${port}`], grace).catch(R.doNothing())
	}
}

/** Takes what run `id` left off the phones it was pushed to: its jars, then the forwards to its streams. */
const clearRuns = async ({
	id,
	pushed,
	ports,
	signal,
}: {
	id: string
	pushed: Set<string>
	ports: ReadonlyMap<Stream, number>
	signal?: AbortSignal
}) => {
	for (const serial of pushed) {
		// Forgotten as it is taken: a later pass does only what arrived since.
		pushed.delete(serial)
		// Side by side: a removal the phone never answers must not use up the time the forwards have.
		await Promise.all([
			removeServer(serial, id, signal),
			...Array.from(ports.values(), (port) =>
				adbRun(['adb', '-s', serial, 'forward', '--remove', `tcp:${port}`], signal).catch(R.doNothing()),
			),
		])
	}
}

/** `clearRuns` for a group's `close`, begun already as `deadline` aborts: a server that no longer ends on its own takes the whole grace to stop. */
const clearer = (run: Parameters<typeof clearRuns>[0], deadline?: AbortSignal) => {
	let early: Promise<void> | undefined
	deadline?.addEventListener('abort', () => void (early = clearRuns(run)), { once: true })
	return async () => {
		await early
		// With no deadline (`cat`, `up`), a phone that stopped answering gets the stop grace from here.
		await clearRuns({ ...run, signal: run.signal ?? graceAfter(AbortSignal.abort()) })
	}
}

/** One phone's server process for one group (its cameras, its mic, its screen or the sound it plays), re-targetable while it runs: `set` restarts it with other streams, or stops it on none. Its id stays fixed for the runner's life, so its readers stay put; each attempt resolves the phone anew, so a phone back on a new ip:port is found again. */
const phoneGroup = ({
	phone,
	resolve,
	options,
	log,
	onState,
	onRefused,
	onOverloaded,
	owned,
	within,
}: GroupArgs & { resolve: string }): DeviceGroup => {
	const scid = runId()
	const cleanup = within && graceAfter(within.deadline)
	const onStep = within?.onStep ?? R.doNothing()
	const ports = new Map<Stream, number>()
	const live = new Set<Stream>()
	/** The live run and the phone it is on, while one is live. */
	let up: (Pick<Awaited<ReturnType<typeof launch>>, 'send' | 'clock' | 'photos'> & { serial: string }) | undefined
	/** Serials the jars went to (a phone back on a new ip:port is a new serial): where `close` cleans up. */
	const pushed = new Set<string>()
	let current: { controller: AbortController; done: Promise<void> } | undefined
	/** The streams of the last run that went live: what to fall back to when the phone refuses a bigger set. */
	let lastLive: readonly Stream[] = []
	const run = async (requested: readonly Stream[], signal: AbortSignal) => {
		let streams = requested
		const aborted = new Promise<void>((done) => {
			signal.addEventListener('abort', () => done(), { once: true })
		})
		const stopped = () => signal.aborted
		// While it keeps failing, each distinct line is logged once, not once per retry.
		let seen = new Set<string>()
		const once: Log = (line) => {
			if (!seen.has(line) || answersSetting(line)) log(line)
			seen.add(line)
		}
		const command = (to: string) => serverCommand(to, scid, SERVER.streamArgs(scid, options(streams), streams))
		const clearBy = cleanup ?? graceAfter(signal)
		let delay = RETRY_MS.first
		/** The serial the phone last answered at, whether the last try got no further than finding it, and whether the wait before it was cut short. */
		let reached: string | undefined
		let [lost, hurried] = [false, false]
		onState(streams, { state: 'starting' })
		while (!signal.aborted) {
			try {
				lost = true
				onStep('finding the phone')
				const serial = await resolvePhone(phone, resolve, signal)
				;[reached, lost] = [serial, false]
				await readyServer(serial, {
					id: scid,
					streams,
					ports,
					onStep,
					signal,
					owned: owned(),
					pushed,
					cleanup: clearBy,
				})
				const server = await launch(command(serial), once, signal, {
					refused: (stream, refusal) => onRefused([stream], refusal),
					display: (stream, off) => onState([stream], { state: 'display', off }),
					settled: (stream) => onState([stream], { state: 'settled' }),
					aborted: () => abortCause(serial, scid, signal),
				})
				onStep("waiting for a frame from hwio's server on the phone")
				for (const stream of streams) live.add(stream)
				up = { ...server, serial }
				lastLive = streams
				onState(streams, { state: 'live', serial, chosen: server.chosen })
				seen = new Set()
				delay = RETRY_MS.first
				const code = await Promise.race([server.exited, aborted])
				for (const stream of streams) live.delete(stream)
				up = undefined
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
			// A phone that can't be found is tried again as soon as adb lists it, once: listed yet not found, it waits like any failure.
			const awaited = lost && !hurried
			if (!awaited) await pause(delay, signal)
			hurried = awaited && (await backWithin(reached, delay, signal))
			delay = Math.min(delay * 2, RETRY_MS.max)
		}
		onState(streams, { state: 'stopped' })
	}

	const clear = clearer({ id: scid, pushed, ports, signal: cleanup }, within?.deadline)

	return {
		id: scid,
		control: (line: string) => {
			up?.send(line)
			return up !== undefined
		},
		clock: () => up?.clock.offset(),
		answers: (withinMs: number) => up?.clock.answers(withinMs) ?? Promise.resolve(false),
		photo: async ({ log: note, signal, ...asked }) => {
			if (!up) throw new Error(`no photo: ${phone}'s cameras are not streaming`)
			const { serial, photos } = up
			const collect = (id: number) => readSocket(serial, SERVER.photoSocket(scid, asked.stream, id), signal)
			return photos.take(asked, { collect, log: note, signal })
		},
		port: (stream: Stream) => (live.has(stream) ? ports.get(stream) : undefined),
		// The last run stops first, so two never fight over a camera.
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
			await clear()
		},
	}
}

/** `phone` over adb, wherever `resolve` finds it. `runs` holds the ids of every run this process has on phones, so no run's sweep takes the jars another just pushed: the caller's, one for all its drivers. */
export const phoneDriver = (phone: string, resolve: string, runs: Set<string>): Driver => ({
	group: (args) => {
		const group = phoneGroup({ ...args, resolve, owned: () => [...args.owned(), ...runs] })
		runs.add(group.id)
		return { ...group, close: () => group.close().finally(() => runs.delete(group.id)) }
	},
	async *readings(args) {
		const { onStep } = args
		onStep?.('finding the phone')
		const serial = await resolvePhone(phone, resolve, args.signal)
		const sensors = sensorsAsked(args.rates) ? await sensorsRun(serial, args, runs) : undefined
		try {
			const told = phoneSignals(serial, asker(args.rates), args.signal)
			yield* poll(async () => {
				onStep?.("asking the phone's services")
				const services = await told()
				onStep?.("waiting for the readings from hwio's server on the phone")
				return [...services, ...((await sensors?.read()) ?? [])]
			}, args)
		} finally {
			await sensors?.stop()
		}
	},
	hardware: async () => ({ cameras: await listCameras(await resolvePhone(phone, resolve), runs) }),
	photo: async (args) => {
		const { signal, onStep } = args
		const cleanup = graceAfter(signal)
		onStep?.('finding the phone')
		const serial = await resolvePhone(phone, resolve, signal)
		onStep?.('checking what the phone streams already')
		await assertFree(serial, (stream) => groupOf(stream) === 'camera', { signal })
		onStep?.("copying hwio's server to the phone")
		const run = await ownRun(serial, runs, { signal, cleanup })
		onStep?.("waiting for the photo from hwio's server on the phone")
		signal.addEventListener('abort', () => void run.end(), { once: true })
		return photoFrom(run.command(SERVER.photoArgs(args)), args).finally(run.end)
	},
})
