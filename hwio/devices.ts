import { messageOf } from '@trenaryja/config'
import * as R from 'remeda'
import { z } from 'zod'
import { phoneNames } from './adb'
import { phoneDriver } from './android'
import { commandDriver } from './commandDevice'
import { computerDriver } from './computer'
import { COMPUTER } from './computerName'
import { computersIn, type ConfigFile, isPhoneIn } from './config'
import { COMPUTER_STREAMS, type DeviceStatus, STREAM_NAMES } from './core'

/** A device and the streams it offers, by the names its feeds go by. */
export const Offer = z.object({ device: z.string(), streams: z.array(z.string()) })
export type Offer = z.infer<typeof Offer>

/** Every device `config` lets hwio reach: this computer, those it gives a `command`, and any other name, a phone over adb that `resolve` finds. */
export const openDevices = (config: Pick<ConfigFile, 'devices'>, resolve: string) => {
	const isPhone = isPhoneIn(config)
	const computers = computersIn(config)
	const driverOf = (device: string) => {
		if (device === COMPUTER) return computerDriver
		const command = config.devices?.[device]?.command
		return command ? commandDriver(command) : phoneDriver(device, resolve)
	}
	return {
		isPhone,
		computers,
		driverOf,
		/** What `device`, a `model` if known, has to stream, or why it can't say. */
		statusOf: (device: string, model = ''): Promise<DeviceStatus> =>
			driverOf(device)
				.hardware()
				.then((hardware) => ({ serial: device, model, ...hardware }))
				.catch((error: unknown) => ({ serial: device, model, error: messageOf(error) })),
		/** Each device with its streams: this computer's all, listed; any other's the ones its kind always has, unasked, so one asleep is offered too. */
		offers: async (): Promise<Offer[]> => {
			const [own, phones] = await Promise.all([
				computerDriver.hardware().catch(() => undefined),
				phoneNames(resolve).then((names) => names.filter(isPhone)),
			])
			const listed = own && 'streams' in own ? own.streams.map(({ name }) => name) : []
			return [
				...computers.map((device) => ({
					device,
					streams: R.unique([...COMPUTER_STREAMS, ...(device === COMPUTER ? listed : [])]),
				})),
				...phones.map((device) => ({ device, streams: [...STREAM_NAMES] })),
			]
		},
	}
}
export type Devices = ReturnType<typeof openDevices>
