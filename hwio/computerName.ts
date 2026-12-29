import { hostname } from 'node:os'

/** The name this computer goes by on its own network, the same from every other computer there: read at each start (5 ms on a Mac). A Mac's `hostname` is whatever the Wi-Fi it joined calls it (seen: `unknown7e4e.home`). */
export const COMPUTER = (
	process.platform === 'darwin'
		? Bun.spawnSync(['scutil', '--get', 'LocalHostName']).stdout.toString().trim()
		: (hostname().split('.', 1)[0] ?? '')
).toLowerCase()
