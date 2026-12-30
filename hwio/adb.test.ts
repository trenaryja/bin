import { describe, expect, test } from 'bun:test'
import { isPhoneHost, staleJars } from './adb'

test('a bare address or dotted name is swept for its port; an ip:port, a serial or a fleet name is not', () => {
	expect(['192.0.2.16', 'phone.lan'].filter(isPhoneHost)).toEqual(['192.0.2.16', 'phone.lan'])
	expect(['192.0.2.16:34281', '0A1B2C3D4E5F6G', 'my-phone'].filter(isPhoneHost)).toEqual([])
})

describe('staleJars', () => {
	const files = [
		'hwio-0000000a.jar',
		'hwio-0000000a-scrcpy.jar',
		'hwio-0000000b.jar',
		'hwio-0000000b-scrcpy.jar',
		'scrcpy-server.jar',
		'hwio-demo.jar',
	]
	test("keeps a running server's pair and anything not an hwio run jar", () => {
		expect(staleJars(files, ['0000000a'], [])).toEqual(['hwio-0000000b.jar', 'hwio-0000000b-scrcpy.jar'])
	})
	test('nothing running: every run jar is stale', () => {
		expect(staleJars(files, [], [])).toHaveLength(4)
	})
	test("a sibling runner's restart spares the camera runner's jars while its server is down", () => {
		// The camera server exited (nothing running holds 0a); the mic runner (0b) sweeps.
		expect(staleJars(files, [], ['0000000a', '0000000b'])).toEqual([])
		expect(staleJars(files, ['0000000b'], ['0000000a', '0000000b'])).toEqual([])
		expect(staleJars(files, [], ['0000000b'])).toEqual(['hwio-0000000a.jar', 'hwio-0000000a-scrcpy.jar'])
	})
})
