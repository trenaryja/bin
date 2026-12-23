import { expect, test } from 'bun:test'
import { isPhoneHost } from './adb'

test('a bare address or dotted name is swept for its port; an ip:port, a serial or a fleet name is not', () => {
	expect(['192.0.2.16', 'phone.lan'].filter(isPhoneHost)).toEqual(['192.0.2.16', 'phone.lan'])
	expect(['192.0.2.16:34281', '0A1B2C3D4E5F6G', 'pixel-5a'].filter(isPhoneHost)).toEqual([])
})
