import { CString, dlopen, FFIType, ptr } from 'bun:ffi'

export const cstring = (text: string) => ptr(Buffer.from(`${text}\0`))

/** macOS's own classes, called by name; `frameworks` are those that hold them. */
export const objc = (frameworks: readonly string[]) => {
	const { symbols: libc } = dlopen('/usr/lib/libSystem.B.dylib', {
		dlopen: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.ptr },
	})
	const { symbols } = dlopen('/usr/lib/libobjc.A.dylib', {
		objc_getClass: { args: [FFIType.ptr], returns: FFIType.ptr },
		sel_registerName: { args: [FFIType.ptr], returns: FFIType.ptr },
		objc_msgSend: { args: [FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.ptr },
		objc_autoreleasePoolPush: { args: [], returns: FFIType.ptr },
		objc_autoreleasePoolPop: { args: [FFIType.ptr], returns: FFIType.void },
	})
	for (const name of frameworks) libc.dlopen(cstring(`/System/Library/Frameworks/${name}.framework/${name}`), 1)
	type Id = ReturnType<typeof symbols.objc_msgSend>
	const send = (object: Id, selector: string, arg?: Id | number) =>
		symbols.objc_msgSend(object, symbols.sel_registerName(cstring(selector)), arg ?? 0)
	const classOf = (name: string) => symbols.objc_getClass(cstring(name))
	const nsString = (text: string) => send(classOf('NSString'), 'stringWithUTF8String:', cstring(text))
	return {
		send,
		classOf,
		nsString,
		/** An `NSString`'s text; '' for none. */
		textOf: (string: Id) => {
			const bytes = string && send(string, 'UTF8String')
			// `===` tells a CString, an object, from the same text.
			return bytes ? new CString(bytes).valueOf() : ''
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
