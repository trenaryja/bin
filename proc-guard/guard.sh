#!/bin/bash
# BSD pkill/pgrep stop parsing options at the first pattern, so `pkill -f vite -P 1` adds "-P" and "1" as patterns and -f "1" kills nearly every process.
name=$(basename "$0")
skip=false
seen_pattern=false
for arg in "$@"; do
	if $skip; then skip=false; continue; fi
	if $seen_pattern; then
		[[ $arg == -* ]] && { echo "$name: refusing — option '$arg' comes after the pattern, so $name would treat it as another pattern. Move every option before the pattern." >&2; exit 2; }
		continue
	fi
	case $arg in
		--) break ;;
		-*) [[ $arg =~ ^-[^FGgPtUusJMNc]*[FGgPtUusJMNc]$ ]] && skip=true ;;
		*) seen_pattern=true ;;
	esac
done
exec "/usr/bin/$name" "$@"
