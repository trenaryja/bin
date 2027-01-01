import { adbEnv } from './adb'
import { CLOCK_EVERY_MS, clockPings } from './clock'
import { SERVER } from './core'
import { type Driver, endedWithin, graceAfter, STOP_GRACE_MS } from './driver'
import { lines } from './lines'
import { asksLocation, parseSensor, sensorKinds } from './phoneSensors'
import { ownRun } from './phoneServer'
import { sensorRates } from './phoneSignals'
import type { Signal } from './signals'

/** The phone's sensors (`Sensors.java`) until `stop`: `read` gives what was heard since the last, each dated by its own time on the phone's clock, mapped onto this computer's; with `once`, the server's one pass. Each distinct line it complains of (a refused location or Bluetooth) goes to `args.warn` as it comes. */
export const sensorsRun = async (serial: string, args: Parameters<Driver['readings']>[0], runs: Set<string>) => {
	const { signal } = args
	args.onStep?.("copying hwio's server to the phone")
	const run = await ownRun(serial, runs, { signal, cleanup: graceAfter(signal) })
	if (signal.aborted) await run.end()
	signal.throwIfAborted()
	const rates = sensorRates(args.rates)
	const child = Bun.spawn(run.command(SERVER.sensorsArgs(args, sensorKinds(rates), asksLocation(rates))), {
		stdin: 'pipe',
		stdout: 'pipe',
		stderr: 'pipe',
		env: adbEnv,
	})
	// The one pass comes `--every` after the server starts.
	if (args.once) args.onWait?.(args.everyMs)
	const clock = clockPings({
		send: (line) => {
			if (child.exitCode !== null) return
			void child.stdin.write(`${line}\n`)
			void child.stdin.flush()
		},
		now: () => performance.now(),
	})
	clock.round()
	const pinging = setInterval(clock.round, CLOCK_EVERY_MS)
	const heard: NonNullable<ReturnType<typeof parseSensor>>[] = []
	const complaints = new Set<string>()
	const complained = (async () => {
		for await (const line of lines(child.stderr)) {
			if (!line || complaints.has(line)) continue
			complaints.add(line)
			args.warn?.(line)
		}
	})()
	const ended = (async () => {
		for await (const line of lines(child.stdout)) {
			const event = clock.heard(line) ? undefined : parseSensor(line)
			if (event) heard.push(event)
		}
		const [code] = await Promise.all([child.exited, complained])
		if (code) throw new Error(`sensors failed: ${[...complaints].join('\n') || `exit ${code}`}`)
	})()
	// Thrown at the next `read`, not as a rejection nothing handles.
	ended.catch(() => {})
	let stopping: Promise<void> | undefined
	/** Closing stdin ends the server on the phone. Once, however often asked. */
	const stop = () =>
		(stopping ??= (async () => {
			clearInterval(pinging)
			await child.stdin.end()
			await endedWithin(child, STOP_GRACE_MS)
			child.kill()
			await run.end()
		})())
	// A server that stopped answering is let go of as `signal` aborts, its jars' removal begun beside it.
	const onAbort = () => {
		void stop()
		void run.end()
	}
	signal.addEventListener('abort', onAbort, { once: true })
	return {
		read: async (): Promise<Signal[]> => {
			if (args.once || child.exitCode !== null) {
				await ended
				// A server closed by the abort exits as one that finished does, its pass never printed.
				signal.throwIfAborted()
			}
			const offset = clock.offset()
			if (!offset) return []
			return heard.splice(0).flatMap(({ phoneMs, found }) =>
				found.map((one) => ({
					...one,
					atMs: performance.timeOrigin + phoneMs + offset.offsetMs,
					withinMs: offset.errorMs,
				})),
			)
		},
		stop: () => {
			signal.removeEventListener('abort', onAbort)
			return stop()
		},
	}
}
