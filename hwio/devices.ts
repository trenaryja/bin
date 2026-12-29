import * as R from 'remeda'
import { z } from 'zod'
import { phoneNames } from './adb'
import { phoneGroup, phoneHealth } from './android'
import { computerGroup, listSources } from './computer'
import { COMPUTER } from './computerName'
import { COMPUTER_STREAMS, STREAM_NAMES } from './core'
import type { Driver } from './driver'

/** What drives `device`: the computer hwio runs on, else an Android phone over adb. */
export const driverOf = (device: string): Driver =>
	device === COMPUTER
		? { group: computerGroup, health: () => Promise.resolve(undefined) }
		: { group: phoneGroup, health: phoneHealth }

/** A device and the streams it offers, by the names its feeds go by. */
export const Offer = z.object({ device: z.string(), streams: z.array(z.string()) })
export type Offer = z.infer<typeof Offer>

/** Every device hwio finds: this computer with all it lists, then each phone (`phoneNames`) with the streams every phone names, unasked, so a sleeping one is listed too; `hwio status` lists a connected one's lenses. */
export const listOffers = async (resolve: string): Promise<Offer[]> => {
	const [sources, phones] = await Promise.all([listSources().catch(() => []), phoneNames(resolve)])
	return [
		{ device: COMPUTER, streams: R.unique([...COMPUTER_STREAMS, ...sources.map(({ name }) => name)]) },
		...phones.map((device) => ({ device, streams: [...STREAM_NAMES] })),
	]
}
