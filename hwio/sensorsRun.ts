import { setImmediate } from 'node:timers/promises'
import { adbEnv } from './adb'
import { clockedChild } from './clock'
import { SERVER } from './core'
import { type Driver, graceAfter } from './driver'
import { lines } from './lines'
import { asksLocation, parseSensor, sensorKinds } from './phoneSensors'
import { ABORTED, isBareAbort, ownRun } from './phoneServer'
import { sensorRates } from './phoneSignals'
import type { Signal, TellSource } from './signals'

/** The phone's sensors (`Sensors.java`) until `stop`, each reading dated by its own time on the phone's clock, mapped onto this computer's: `passes` gives them as they are heard, calling `tell` once the server answers and once its first pass has been taken (`SERVER.sensorsTold`); `read`, with `once`, the server's one pass. Each distinct line it complains of (a refused location or Bluetooth) goes to `args.warn` as it comes, and why it aborted where that came as it was told to stop. `lift`: whether it may lift the phone's limit on location, which it does only where location is asked for by name. */
export const sensorsRun = async (
	serial: string,
	args: Parameters<Driver['readings']>[0],
	{ lift, runs }: { lift: boolean; runs: Set<string> },
) => {
	const { signal } = args
	args.onStep?.("copying hwio's server to the phone")
	const run = await ownRun(serial, runs, { signal, cleanup: graceAfter(signal) })
	if (signal.aborted) await run.end()
	signal.throwIfAborted()
	const rates = sensorRates(args.rates)
	const asked = { kinds: sensorKinds(rates), lift: lift && asksLocation(rates) }
	const command = run.command((id) => SERVER.sensorsArgs(id, args, asked))
	const child = Bun.spawn(command, { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: adbEnv })
	// The one pass comes `--every` after the server starts.
	if (args.once) args.onWait?.(args.everyMs)
	const server = clockedChild(child)
	const { clock } = server
	clock.round()
	const heard: NonNullable<ReturnType<typeof parseSensor>>[] = []
	const complaints = new Set<string>()
	/** Resolves at each line of the server's, a clock reply too: what was heard before the first of those waits on it. */
	let more = Promise.withResolvers<boolean>()
	let over = false
	let told = false
	let stopping: Promise<void> | undefined
	const complained = (async () => {
		for await (const line of lines(child.stderr)) {
			if (!line || isBareAbort(line) || complaints.has(line)) continue
			complaints.add(line)
			args.warn?.(line)
		}
	})()
	const ended = (async () => {
		for await (const line of lines(child.stdout)) {
			const event = clock.heard(line) ? undefined : parseSensor(line)
			if (event) heard.push(event)
			told ||= line === SERVER.sensorsTold
			more.resolve(true)
		}
		const [code] = await Promise.all([child.exited, complained])
		if (code === ABORTED) {
			const why = `sensors failed: ${await run.aborted()}`
			// Told to stop: no one waits for the error.
			if (stopping) args.warn?.(why)
			throw new Error(why)
		}
		if (code) throw new Error(`sensors failed: ${[...complaints].join('\n') || `exit ${code}`}`)
	})()
	// Thrown by `read` or `passes`, not as a rejection nothing handles.
	void ended
		.catch(() => {})
		.then(() => {
			over = true
			more.resolve(true)
		})
	/** Closing stdin ends the server on the phone. Once, however often asked. */
	const stop = () =>
		(stopping ??= (async () => {
			await server.stop()
			// Its abort's cause is told before this resolves.
			await Promise.all([run.end(), ended.catch(() => {})])
		})())
	// A server that stopped answering is let go of as `signal` aborts, its jars' removal begun beside it.
	const onAbort = () => {
		void stop()
		void run.end()
	}
	signal.addEventListener('abort', onAbort, { once: true })
	const drain = (): Signal[] => {
		const offset = clock.offset()
		if (!offset) return []
		return heard.splice(0).flatMap(({ phoneMs, found }) =>
			found.map((one) => ({
				...one,
				atMs: performance.timeOrigin + phoneMs + offset.offsetMs,
				withinMs: offset.errorMs,
			})),
		)
	}
	/** What was heard so far, as one pass, whether its first pass is in, and whether the server will say no more. */
	const take = () => {
		more = Promise.withResolvers()
		const pass = drain()
		// Some may still wait on the clock's first reply to be dated.
		return { pass, told: told && heard.length === 0, last: over }
	}
	return {
		read: async () => {
			await ended
			// A server closed by the abort exits as one that finished does, its pass never printed.
			signal.throwIfAborted()
			return drain()
		},
		passes: async function* passes(tell: TellSource) {
			let [up, reported] = [false, false]
			for (let last = false; !last;) {
				await more.promise
				// The lines that came with this one are heard first, so a print of the server's stays one pass.
				await setImmediate()
				const taken = take()
				last = taken.last
				if (!up && !last) tell({ up: true })
				up = true
				if (taken.pass.length > 0) yield taken.pass
				if (taken.told && !reported) tell({ reported: true })
				reported ||= taken.told
			}
			if (!signal.aborted) await ended
		},
		stop: () => {
			signal.removeEventListener('abort', onAbort)
			return stop()
		},
	}
}
