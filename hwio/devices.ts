import { phoneGroup, phoneHealth } from './android'
import { computerGroup } from './computer'
import { COMPUTER } from './computerName'
import type { Driver } from './driver'

/** What drives `device`: the computer hwio runs on, else an Android phone over adb. */
export const driverOf = (device: string): Driver =>
	device === COMPUTER
		? { group: computerGroup, health: () => Promise.resolve(undefined) }
		: { group: phoneGroup, health: phoneHealth }
