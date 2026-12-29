import { messageOf } from '@trenaryja/config'
import { once } from 'node:events'
import { createServer, type Socket } from 'node:net'
import * as R from 'remeda'
import type { ClockOffset } from './clock'
import type { Stream, StreamOptions } from './core'
import { type Chosen, type DeviceGroup, type GroupArgs, RETRY_MS, STOP_GRACE_MS } from './driver'
import { joinOffset, tsPackets } from './mpegts'

/** Gives one stream's packets out on a local port. What came since the last join point waits for the first reader, so it starts there instead of at the next keyframe. */
const serveChunks = async () => {
	const readers = new Set<Socket>()
	let waiting: Uint8Array[] = []
	const server = createServer((socket) => {
		for (const chunk of waiting.splice(0)) socket.write(chunk)
		readers.add(socket)
		socket.on('error', () => socket.destroy())
		socket.on('close', () => readers.delete(socket))
	})
	await once(server.listen(0, '127.0.0.1'), 'listening')
	const address = server.address()
	if (!address || typeof address === 'string') throw new Error('no local port to serve a stream on')
	return {
		port: address.port,
		write: tsPackets((packets) => {
			for (const socket of readers) socket.write(packets)
			if (readers.size > 0) return
			const at = joinOffset(packets)
			if (at >= 0) waiting = [packets.subarray(at)]
			else if (waiting.length > 0) waiting.push(packets)
		}),
		close: () => {
			for (const socket of readers) socket.destroy()
			server.close()
		},
	}
}

/**
 * Gives out what `child` writes, MPEG-TS, on a local port until it exits: throws `why`, or that it sent nothing for `silentMs`.
 * - `onLive` hears the port with the first bytes.
 * - `stop` asks it to end once `signal` aborts; still running `STOP_GRACE_MS` later, it is killed.
 */
export const streamFrom = async (
	child: Pick<Bun.Subprocess<Bun.Spawn.Writable, 'pipe'>, 'stdout' | 'exited' | 'kill'>,
	{
		signal,
		silentMs,
		stop,
		onLive,
		why,
	}: {
		signal: AbortSignal
		silentMs: number
		stop: () => void
		onLive: (port: number) => void
		why: () => Promise<string>
	},
) => {
	const served = await serveChunks()
	const end = () => {
		stop()
		const timer = setTimeout(() => child.kill('SIGKILL'), STOP_GRACE_MS)
		void child.exited.finally(() => clearTimeout(timer))
	}
	const silent = new AbortController()
	const silence = setTimeout(() => silent.abort(), silentMs)
	const ending = AbortSignal.any([signal, silent.signal])
	ending.addEventListener('abort', end, { once: true })
	if (ending.aborted) end()
	try {
		let live = false
		for await (const chunk of child.stdout) {
			silence.refresh()
			if (!live) onLive(served.port)
			live = true
			served.write(chunk)
		}
		if (silent.signal.aborted)
			throw new Error(`sent nothing for ${silentMs / 1000} s: another program may be holding it`)
		throw new Error(await why())
	} finally {
		clearTimeout(silence)
		ending.removeEventListener('abort', end)
		served.close()
		await child.exited
	}
}

/** One stream's run: streams until it ends, throwing why, or until `signal` aborts. `onLive` takes the local port it is on, and again whenever what its picture `chosen` is known or changes; `onSettled`, that a camera's exposure settled. */
export type StreamRun = (args: {
	stream: Stream
	options: StreamOptions
	/** Says each distinct line once until the stream is live again, not once per retry. */
	log: GroupArgs['log']
	signal: AbortSignal
	onLive: (port: number, chosen?: Chosen) => void
	onSettled: () => void
}) => Promise<void>

/** A computer's group: a process per stream (`run`), each started again when it ends, so turning one on or off never touches another. `clock` is asked only while one streams. */
export const processGroup = (
	{ phone, options, log, onState, onRefused }: GroupArgs,
	{ run, clock }: { run: StreamRun; clock: () => ClockOffset | undefined },
): DeviceGroup => {
	const ports = new Map<Stream, number>()
	const running = new Map<Stream, { asked: object; controller: AbortController; done: Promise<void> }>()

	const keepStreaming = async (stream: Stream, asked: StreamOptions, signal: AbortSignal) => {
		const aborted = new Promise<void>((resolve) => {
			signal.addEventListener('abort', () => resolve(), { once: true })
		})
		const said = new Set<string>()
		const logOnce: GroupArgs['log'] = (line, fields) => {
			if (!said.has(line)) log(line, { stream, ...fields })
			said.add(line)
		}
		let delay = RETRY_MS.first
		const stopped = () => signal.aborted
		const onLive = (port: number, chosen?: Chosen) => {
			ports.set(stream, port)
			delay = RETRY_MS.first
			said.clear()
			onState([stream], { state: 'live', serial: phone, chosen: new Map(chosen && [[stream, chosen]]) })
		}
		const onSettled = () => onState([stream], { state: 'settled' })
		onState([stream], { state: 'starting' })
		while (!signal.aborted) {
			try {
				await run({ stream, options: asked, log: logOnce, signal, onLive, onSettled })
			} catch (error) {
				if (stopped()) break
				logOnce(messageOf(error), { level: 'error' })
				onState([stream], { state: 'retrying', error: messageOf(error), retryInMs: delay })
			} finally {
				ports.delete(stream)
			}
			await Promise.race([Bun.sleep(delay), aborted])
			delay = Math.min(delay * 2, RETRY_MS.max)
		}
		onState([stream], { state: 'stopped' })
	}

	const set: DeviceGroup['set'] = async (streams) => {
		const within = options(streams)
		const asked = R.pick(within, ['width', 'height', 'fps', 'bitrate', 'codec'])
		const ending = [...running].filter(
			([stream, started]) => !streams.includes(stream) || !R.isDeepEqual<object>(started.asked, asked),
		)
		for (const [stream, { controller }] of ending) {
			controller.abort()
			running.delete(stream)
		}
		const ended = Promise.all(ending.map(([, { done }]) => done))
		const starting = streams.filter((stream) => !running.has(stream))
		for (const stream of starting) {
			const controller = new AbortController()
			const done = ended.then(() => keepStreaming(stream, within, controller.signal))
			running.set(stream, { asked, controller, done })
		}
		await ended
	}

	return {
		id: phone,
		control: (line) => {
			const [verb, stream, ...rest] = line.split(' ')
			if (verb !== 'set' || !stream) return false
			const settings = rest.slice(2)
			log(`${settings.join(' ')}: a computer's cameras take no settings from hwio yet`, { stream, level: 'warning' })
			for (const setting of settings) {
				const [key = '', wire = ''] = setting.split('=', 2)
				onRefused([stream], { key, wire })
			}
			return false
		},
		clock: () => (ports.size > 0 ? clock() : undefined),
		port: (stream) => ports.get(stream),
		set,
		close: () => set([]),
	}
}
