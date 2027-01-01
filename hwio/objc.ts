import { CString, dlopen, FFIType, type JSCallback, ptr } from 'bun:ffi'
import * as R from 'remeda'

export const cstring = (text: string) => ptr(Buffer.from(`${text}\0`))

/** macOS's own classes, called by name; `frameworks` are those that hold them. */
export const objc = (frameworks: readonly string[]) => {
	const libc = dlopen('/usr/lib/libSystem.B.dylib', {
		dlopen: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.ptr },
	})
	const runtime = dlopen('/usr/lib/libobjc.A.dylib', {
		objc_getClass: { args: [FFIType.ptr], returns: FFIType.ptr },
		sel_registerName: { args: [FFIType.ptr], returns: FFIType.ptr },
		objc_msgSend: { args: [FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.ptr },
		objc_autoreleasePoolPush: { args: [], returns: FFIType.ptr },
		objc_autoreleasePoolPop: { args: [FFIType.ptr], returns: FFIType.void },
	})
	const wide = dlopen('/usr/lib/libobjc.A.dylib', {
		objc_msgSend: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
		objc_allocateClassPair: { args: [FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.ptr },
		class_addMethod: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.bool },
		objc_registerClassPair: { args: [FFIType.ptr], returns: FFIType.void },
	})
	const loop = dlopen('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation', {
		CFRunLoopRunInMode: { args: [FFIType.ptr, FFIType.f64, FFIType.bool], returns: FFIType.i32 },
	})
	const { symbols } = runtime
	for (const name of frameworks) libc.symbols.dlopen(cstring(`/System/Library/Frameworks/${name}.framework/${name}`), 1)
	type Id = ReturnType<typeof symbols.objc_msgSend>
	const send = (object: Id, selector: string, arg?: Id | number) =>
		symbols.objc_msgSend(object, symbols.sel_registerName(cstring(selector)), arg ?? 0)
	const classOf = (name: string) => symbols.objc_getClass(cstring(name))
	const nsString = (text: string) => send(classOf('NSString'), 'stringWithUTF8String:', cstring(text))
	const selector = (name: string) => symbols.sel_registerName(cstring(name))
	/** An `NSString`'s text; '' for none. */
	const textOf = (string: Id) => {
		const bytes = string && send(string, 'UTF8String')
		// `===` tells a CString, an object, from the same text.
		return bytes ? new CString(bytes).valueOf() : ''
	}
	return {
		send,
		textOf,
		/** What an object says of itself: a string's text, a number's digits; '' for none. */
		described: (object: Id) => textOf(send(object, 'description')),
		/** What a dictionary holds at `key`; none where it holds nothing there. */
		get: (dictionary: Id, key: string) => send(dictionary, 'objectForKey:', nsString(key)),
		/** An array's objects, in order; none for none. */
		items: (array: Id) => R.times(Number(send(array, 'count') ?? 0), (i) => send(array, 'objectAtIndex:', i)),
		/** Lets go of the calls this opened, about 2 KB a time (measured): nothing else here may be called after. */
		close: () => {
			for (const library of [libc, runtime, wide, loop]) library.close()
		},
		classOf,
		nsString,
		/** `send` with up to three arguments, each an object or none. */
		// eslint-disable-next-line max-params -- an object, a selector and its three arguments
		sendAll: (object: Id, name: string, a: Id = null, b: Id = null, c: Id = null) =>
			wide.symbols.objc_msgSend(object, selector(name), a, b, c),
		/** An object macOS calls back: each of `methods` by its selector, with its Objective-C type encoding and what runs. Its class is its own, so two never share what runs. */
		objectOf: (methods: Record<string, { types: string; run: JSCallback }>) => {
			const made = wide.symbols.objc_allocateClassPair(
				classOf('NSObject'),
				cstring(`Hwio${crypto.randomUUID().replaceAll('-', '')}`),
				0,
			)
			for (const [name, { types, run }] of Object.entries(methods))
				wide.symbols.class_addMethod(made, selector(name), run.ptr, cstring(types))
			wide.symbols.objc_registerClassPair(made)
			return send(send(made, 'alloc'), 'init')
		},
		/** Has macOS hand this thread all it holds for it: what it calls back runs here, during the call. */
		turn: () => {
			const mode = nsString('kCFRunLoopDefaultMode')
			// 4 is `kCFRunLoopRunHandledSource`: something ran, and more may wait.
			while (loop.symbols.CFRunLoopRunInMode(mode, 0, true) === 4);
		},
		/** The dictionary, array or number a property list's `xml` says. */
		plist: (xml: string) => send(nsString(`<plist version="1.0">${xml}</plist>`), 'propertyList'),
		/** Runs `work`, then frees every object macOS made for it that nothing holds. */
		pooled: <T>(work: () => T) => {
			const pool = symbols.objc_autoreleasePoolPush()
			try {
				return work()
			} finally {
				symbols.objc_autoreleasePoolPop(pool)
			}
		},
	}
}
export type Objc = ReturnType<typeof objc>
