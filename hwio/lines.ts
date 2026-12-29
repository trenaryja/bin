/** Each line of `stream` as it comes, trimmed. */
export async function* lines(stream: ReadableStream<Uint8Array>) {
	const decoder = new TextDecoder()
	let rest = ''
	for await (const chunk of stream) {
		const parts = (rest + decoder.decode(chunk, { stream: true })).split('\n')
		rest = parts.pop() ?? ''
		for (const line of parts) yield line.trim()
	}
	if (rest.trim()) yield rest.trim()
}
