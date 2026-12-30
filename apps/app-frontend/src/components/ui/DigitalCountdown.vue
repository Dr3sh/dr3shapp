<script setup lang="ts">
import { computed } from 'vue'

const props = defineProps<{
	value: string
}>()

const characters = computed(() => {
	const raw = String(props.value || '')
	return raw.split('').map((char, index) => ({
		slotKey: `${raw.length}-${index}`,
		char,
		isDigit: /\d/.test(char),
	}))
})
</script>

<template>
	<span class="digital-countdown" :aria-label="value">
		<template v-for="item in characters" :key="item.slotKey">
			<span v-if="item.isDigit" class="digital-digit-slot">
				<Transition name="digital-roll">
					<span :key="item.char" class="digital-digit-char">{{ item.char }}</span>
				</Transition>
			</span>
			<span v-else class="digital-sep">{{ item.char === ' ' ? '\u00A0' : item.char }}</span>
		</template>
	</span>
</template>

<style scoped>
.digital-countdown {
	display: inline-flex;
	align-items: center;
	font-variant-numeric: tabular-nums;
	vertical-align: bottom;
}

.digital-digit-slot {
	display: inline-grid;
	overflow: hidden;
	height: 1.25em;
	line-height: 1.25em;
	width: 1ch;
	text-align: center;
}

.digital-digit-char {
	grid-area: 1 / 1;
	display: block;
	will-change: transform, opacity;
}

.digital-sep {
	display: inline-block;
	line-height: 1.25em;
}

.digital-roll-enter-active,
.digital-roll-leave-active {
	transition:
		transform 380ms cubic-bezier(0.22, 1, 0.36, 1),
		opacity 380ms ease;
}

.digital-roll-enter-from {
	transform: translateY(100%);
	opacity: 0;
}

.digital-roll-leave-to {
	transform: translateY(-100%);
	opacity: 0;
}
</style>
