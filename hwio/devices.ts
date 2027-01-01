import { messageOf } from '@trenaryja/config'
import * as R from 'remeda'
import { z } from 'zod'
import { connectedPhones, phoneNames } from './adb'
import { phoneDriver } from './android'
import { commandDriver } from './commandDevice'
import { computedSignals } from './computed'
import { computerDriver } from './computer'
import { COMPUTER } from './computerName'
import { computersIn, type ConfigFile, isPhoneIn } from './config'
import { COMPUTER_STREAMS, computerStreams, type DeviceStatus, STREAM_NAMES, type UpOptions } from './core'

/** A device and the streams it offers, by the names its feeds go by. */
export const Offer = z.object({ device: z.string(), streams: z.array(z.string()).readonly() })
export type Offer = z.infer<typeof Offer>

/** Every device `config` lets hwio reach: this computer, those it gives a `command`, and any other name, a phone over adb that `resolve` finds. `reach` hears before adb is first needed (`releasing`). */
export const openDevices = (
	config: Pick<ConfigFile, 'devices' | 'signals'>,
	{ resolve, 'location-lift': lift }: Pick<UpOptions, 'resolve' | 'location-lift'>,
	reach: () => void = R.doNothing(),
) => {
	const isPhone = isPhoneIn(config)
	const computers = computersIn(config)
	const runs = new Set<string>()
	const driverOf = (device: string) => {
		if (device === COMPUTER) return computerDriver
		const command = config.devices?.[device]?.command
		if (command) return commandDriver(command)
		reach()
		return phoneDriver(device, { resolve, lift: lift === 'on', runs })
	}
	/** `phoneNames` of `resolve`. */
	const phones = () => {
		reach()
		return phoneNames(resolve)
	}
	return {
		isPhone,
		computers,
		/** Every device the file names, and this computer: what a signal's `devices` holds. */
		known: R.unique([COMPUTER, ...R.keys(config.devices ?? {})]),
		signals: computedSignals(config.signals),
		driverOf,
		reach,
		phoneNames: phones,
		/** The phones adb has connected. */
		connectedPhones: () => {
			reach()
			return connectedPhones()
		},
		/** What `device`, a `model` if known, has to stream, or why it can't say. */
		statusOf: (device: string, model = ''): Promise<DeviceStatus> =>
			driverOf(device)
				.hardware()
				.then((hardware) => ({ serial: device, model, ...hardware }))
				.catch((error: unknown) => ({ serial: device, model, error: messageOf(error) })),
		/** Each device with its streams: this computer's all, listed; any other's the ones its kind always has, unasked, so one asleep is offered too. */
		offers: async (): Promise<Offer[]> => {
			const [own, named] = await Promise.all([
				computerDriver.hardware().catch(() => undefined),
				phones().then((names) => names.filter(isPhone)),
			])
			const listed = own && 'streams' in own ? computerStreams(own.streams.map(({ name }) => name)) : COMPUTER_STREAMS
			return [
				...computers.map((device) => ({ device, streams: device === COMPUTER ? listed : COMPUTER_STREAMS })),
				...named.map((device) => ({ device, streams: STREAM_NAMES })),
			]
		},
	}
}
export type Devices = ReturnType<typeof openDevices>
