import { Box, Text } from 'ink'
import type { ReactNode } from 'react'

type ModalProps = {
	children: ReactNode
	title: string
}

export function Modal({ title, children }: ModalProps) {
	return (
		<Box flexDirection='column' paddingX={2} paddingY={1} borderStyle='round' borderColor='cyan'>
			<Text bold color='cyan'>
				{title}
			</Text>
			<Text> </Text>
			{children}
		</Box>
	)
}
