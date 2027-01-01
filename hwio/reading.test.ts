import type { Socket } from 'bun'
import { expect, test } from 'bun:test'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as R from 'remeda'
import { deviceReadings } from './computed'
import { AUTO, parseStreamOptions, SERVER, UP_OPTIONS } from './core'
import { openDevices } from './devices'
import type { Driver } from './driver'
import { tsDemuxer } from './mpegts'
import { startSession } from './session'
import { parseRates, type Reading } from './signals'
import { systemMs } from './time'

const FRAME_MS = 1000 / 30

const run = async (...command: string[]) => {
	const { stdout, exited } = Bun.spawn(command, { stderr: 'inherit' })
	const text = await new Response(stdout).text()
	expect(await exited).toBe(0)
	return text
}

/** Two seconds of a camera's MPEG-TS, a run of packets per frame, and the first frame's time on the camera's clock, ms. */
const picture = async (path: string) => {
	const source = ['-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=30:duration=2', '-c:v', 'mpeg2video']
	await run('ffmpeg', '-v', 'error', '-y', ...source, '-output_ts_offset', '5000', '-f', 'mpegts', path)
	const bytes = await Bun.file(path).bytes()
	const seenUs: number[] = []
	tsDemuxer(SERVER.pid('back'), true, ({ ptsUs }) => void seenUs.push(ptsUs))(bytes)
	const starts = R.range(0, bytes.length / 188).filter(
		(index) => bytes[index * 188 + 1] === 0x41 && bytes[index * 188 + 2] === 0,
	)
	// The tables before the first frame go with it.
	const frames = starts.map((start, index) =>
		bytes.slice(index ? start * 188 : 0, (starts[index + 1] ?? Infinity) * 188),
	)
	return { frames, firstMs: (seenUs[0] ?? 0) / 1000 }
}

test.skipIf(!Bun.which('ffmpeg'))(
	'a recorded stream gives back the lines of the readings asked of it, each at its moment on the clock its frames are stamped on',
	async () => {
		const path = join(tmpdir(), `hwio-${crypto.randomUUID()}.ts`)
		const { frames, firstMs } = await picture(path)
		const taken: { line: string; atMs: number }[] = []
		const asked: string[] = []
		let startMs = 0
		const play = async (socket: Socket) => {
			startMs = performance.now()
			for (const [index, frame] of frames.entries()) {
				// Each lands 100 ms after its capture.
				await Bun.sleep(startMs + index * FRAME_MS + 100 - performance.now())
				socket.write(frame)
			}
		}
		const source = Bun.listen({
			hostname: '127.0.0.1',
			port: 0,
			socket: { open: (socket) => void play(socket), data: R.doNothing() },
		})
		const driver: Pick<Driver, 'group' | 'readings'> = {
			group: ({ onState }) => ({
				id: 'porch',
				control: () => false,
				// Its frames are on the monotonic clock, 131 s behind the boot clock a camera claims.
				clock: () => {
					const monotonicOffsetMs = startMs - firstMs
					return { offsetMs: monotonicOffsetMs - 131_000, monotonicOffsetMs, errorMs: 1 }
				},
				port: () => source.port,
				set: (streams) => {
					if (streams.length > 0) onState(streams, { state: 'live', serial: 'porch', chosen: new Map() })
					return Promise.resolve()
				},
				close: () => Promise.resolve(),
			}),
			readings: async function* readings({ device, clock, signal, rates }) {
				asked.push(JSON.stringify(rates))
				for (let pass = 0; !signal.aborted; pass++) {
					const atMs = performance.now()
					const reading: Reading = {
						...clock.at(systemMs()),
						device,
						name: 'wifi.network',
						value: `${pass} ${'Zoë’s 網路 '.repeat(20)}`,
					}
					taken.push({ line: `${JSON.stringify(reading)}\n`, atMs })
					yield [reading]
					await Bun.sleep(100)
				}
			},
		}
		const all = openDevices({}, { resolve: '', 'location-lift': 'off' })
		const devices = { ...all, isPhone: () => false, driverOf: () => ({ ...all.driverOf('porch'), ...driver }) }
		const options = parseStreamOptions(R.mapValues(UP_OPTIONS, R.prop('default')), AUTO)
		const readings = deviceReadings(devices, 'none')
		const session = startSession({
			devices,
			options: () => options,
			remembered: { load: () => ({ ceilings: {}, relays: {} }), save: R.doNothing(), where: '' },
			readings,
			log: R.doNothing(),
		})
		const record = async (every: string) => {
			const body = await session.stream({ phone: 'porch', stream: 'camera' }, { readings: parseRates(every) })
			const chunks: Uint8Array[] = []
			for await (const chunk of body) {
				chunks.push(chunk)
				if (performance.now() - startMs > 1200) break
			}
			await Bun.write(path, Buffer.concat(chunks))
			return run('ffprobe', '-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', path)
		}

		expect(await record('off')).not.toContain('data')
		expect(asked).toEqual([])

		expect(await record('0')).toContain('data')
		const lines = await run('ffmpeg', '-v', 'error', '-i', path, '-map', '0:d', '-c', 'copy', '-f', 'data', '-')
		const times = await run(
			...R.split('ffprobe -v error -select_streams d -show_entries packet=pts_time -of csv=p=0', ' '),
			path,
		)
		const carried = lines.split('\n').filter(Boolean)
		const stamps = times.split('\n').filter(Boolean).map(Number.parseFloat)
		expect(carried.length).toBeGreaterThan(5)
		expect(stamps).toHaveLength(carried.length)
		for (const [index, line] of carried.entries()) {
			const reading = taken.find((one) => one.line === `${line}\n`)
			const frameMs = firstMs + (reading?.atMs ?? NaN) - startMs
			// One taken before the picture began goes with its first frame.
			expect(Math.abs((stamps[index] ?? NaN) * 1000 - Math.max(frameMs, firstMs))).toBeLessThan(3)
		}

		await session.close()
		await readings.close()
		source.stop(true)
		await Bun.file(path).delete()
	},
	20_000,
)
