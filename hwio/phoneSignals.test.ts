import { expect, test } from 'bun:test'
import { parseSignals } from './phoneSignals'

test("Wi-Fi's signal and Tx link speed, and nothing that names the network", () => {
	const line =
		'WifiInfo: SSID: "x", BSSID: 00:00:00:00:00:00, MAC: 00:00:00:00:00:00, IP: /192.0.2.5, Security type: 2, Supplicant state: COMPLETED, Wi-Fi standard: 11ac, RSSI: -42, Link speed: 780Mbps, Tx Link speed: 780Mbps, Max Supported Tx Link speed: 866Mbps, MLO Information: , AP MLO Affiliated links: [MloLink{5GHz, channel: 36, id: 0, state: MLO_LINK_STATE_IDLE, RSSI: -127, Rx Link speed: -1Mbps, Tx Link speed: -1Mbps}], Vendor Data: <none>'
	expect(parseSignals(line)).toEqual([
		{ name: 'wifi.signal', value: -42, unit: 'dB[mW]' },
		{ name: 'wifi.rate', value: 780, unit: 'Mbit/s' },
	])
})

test("the serving technology's power and level, numbered by its SIM, and nothing for a SIM with no power", () => {
	const dump = [
		// On Wi-Fi calling.
		'    mSignalStrength=SignalStrength:{mCdma=CellSignalStrengthCdma: cdmaDbm=2147483647 evdoDbm=2147483647 level=0,mLte=CellSignalStrengthLte: rssi=2147483647 rsrp=2147483647 level=0,mNr=CellSignalStrengthNr:{ csiRsrp = -140 csiRsrq = -20 ssRsrp = 2147483647 level = 0 },primary=CellSignalStrengthNr}',
		'    mSignalStrength=SignalStrength:{mCdma=CellSignalStrengthCdma: cdmaDbm=2147483647 evdoDbm=2147483647 level=0,mLte=CellSignalStrengthLte: rssi=-67 rsrp=-97 rsrq=-12 rssnr=-1 cqiTableIndex=1 cqi=11 ta=0 level=4 parametersUseForLevel=0,mNr=CellSignalStrengthNr:{ csiRsrp = 2147483647 csiRsrq = 2147483647 ssRsrp = 2147483647 level = 0 },primary=CellSignalStrengthLte}',
	].join('\n')
	expect(parseSignals(dump)).toEqual([
		{ name: 'cell.signal-2', value: -97, unit: 'dB[mW]' },
		{ name: 'cell.level-2', value: 4 },
	])
})

test("the battery's health, its full charge against its design's, and its charge cycles", () => {
	const dump = [
		'/sys/class/power_supply/battery/charge_full:5020000',
		'/sys/class/power_supply/battery/charge_full_design:5282500',
		'/sys/class/power_supply/battery/cycle_count:258',
	].join('\n')
	expect(parseSignals(dump)).toEqual([
		{ name: 'battery.health', value: (5_020_000 / 5_282_500) * 100, unit: '%' },
		{ name: 'battery.cycles', value: 258 },
	])
})

// A Pixel 4 XL's, read while it streamed two lenses.
test('memory and swap free, and what the camera HAL holds, resident and swapped', () => {
	const dump = [
		'MemAvailable:    1258820 kB',
		'SwapFree:        1483516 kB',
		'VmRSS:\t  401912 kB',
		'VmSwap:\t   27944 kB',
	]
	expect(parseSignals(dump.join('\n'))).toEqual([
		{ name: 'memory.free', value: 1_258_820 * 1024, unit: 'By' },
		{ name: 'memory.camera', value: 429_856 * 1024, unit: 'By' },
		{ name: 'swap.free', value: 1_483_516 * 1024, unit: 'By' },
	])
})
