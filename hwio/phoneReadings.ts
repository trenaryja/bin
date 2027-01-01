import * as R from 'remeda'
import { resolvePhone } from './adb'
import type { Driver } from './driver'
import { phoneSignals, sensorsAsked, serviceRates, toldByServices } from './phoneSignals'
import { sensorsRun } from './sensorsRun'
import {
	asker,
	asksAny,
	merged,
	passMsOf,
	poll,
	polled,
	type ReadingsArgs,
	readingsOf,
	type Signal,
	sourcesOf,
} from './signals'

/** Each pass of `passes` as readings, as it comes. */
const asReadings = async function* asReadings(passes: AsyncIterable<Signal[]>, { device, clock }: ReadingsArgs) {
	for await (const pass of passes) {
		await clock.asked
		yield readingsOf(device, pass, clock)
	}
}

/** `phone`'s readings (`Driver.readings`): what its services tell and what hwio's server hears of its sensors, each pass as it comes, or both in one with `once`. */
export const phoneReadings = async function* phoneReadings(
	args: Parameters<Driver['readings']>[0],
	{ phone, resolve, ...run }: { phone: string; resolve: string; lift: boolean; runs: Set<string> },
) {
	const { onStep } = args
	const services = serviceRates(args.rates)
	const both = asksAny(services) && sensorsAsked(args.rates)
	// Said before anything is waited on, so a run due to take over is known to be unready from its start.
	const [ofServices = R.doNothing(), ofSensors = ofServices] = sourcesOf(both ? 2 : 1, args.sources)
	onStep?.('finding the phone')
	const serial = await resolvePhone(phone, resolve, args.signal)
	const sensors = sensorsAsked(args.rates) ? await sensorsRun(serial, args, run) : undefined
	// Aborted as the reader leaves, so neither source reads on.
	const left = new AbortController()
	try {
		const signal = AbortSignal.any([args.signal, left.signal])
		const told = asksAny(services) ? phoneSignals(serial, asker(services), signal) : undefined
		const ask = async () => {
			onStep?.("asking the phone's services")
			return (await told?.()) ?? []
		}
		if (args.once)
			return yield* poll(async () => {
				const asked = await ask()
				onStep?.("waiting for the readings from hwio's server on the phone")
				return [...asked, ...((await sensors?.read()) ?? [])]
			}, args)
		yield* merged([
			...(told
				? [
						polled(
							ask,
							{ ...args, signal, rates: services, everyMs: passMsOf(services) },
							ofServices,
							// Beside the sensors, which tell nothing while theirs stays the same.
							sensors && toldByServices,
						),
					]
				: []),
			...(sensors ? [asReadings(sensors.passes(ofSensors), args)] : []),
		])
	} finally {
		left.abort()
		await sensors?.stop()
	}
}
