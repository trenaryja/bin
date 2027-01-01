import { expect, test } from 'bun:test'
import { parseSensor } from './phoneSensors'

test("a phone's fix is its W3C coordinates, each in its own unit, and what it lacks is not told", () => {
	expect(
		parseSensor('android.location\tfused\t1\t81234567000000\t12.3456789,-98.7654321,4.5,120.25,1.5,NaN,0.25'),
	).toEqual({
		phoneMs: 81_234_567,
		found: [
			{ name: 'location.latitude', value: 12.3456789, unit: 'deg' },
			{ name: 'location.longitude', value: -98.7654321, unit: 'deg' },
			{ name: 'location.accuracy', value: 4.5, unit: 'm' },
			{ name: 'location.altitude', value: 120.25, unit: 'm' },
			{ name: 'location.altitude-accuracy', value: 1.5, unit: 'm' },
			{ name: 'location.speed', value: 0.25, unit: 'm/s' },
		],
	})
})
