<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import AppButton from '@/components/app/AppButton.vue'
import { rosterWorksheetRowCount, type RosterWorksheet } from '@/services/school-roster-file'

const props = defineProps<{ sheets: RosterWorksheet[]; disabled: boolean }>()
const emit = defineEmits<{ apply: [sheets: RosterWorksheet[]]; invalidate: [] }>()
const checked = ref<string[]>([])
const choices = computed(() => props.sheets.map((sheet) => ({
  name: sheet.name, count: rosterWorksheetRowCount(sheet),
})))
watch(() => props.sheets, () => { checked.value = [] })
</script>

<template>
  <fieldset :disabled="disabled" class="roster-worksheet-picker">
    <legend>选择要导入的工作表</legend>
    <label v-for="sheet in choices" :key="sheet.name">
      <input v-model="checked" type="checkbox" :value="sheet.name" :disabled="sheet.count === 0" @change="emit('invalidate')">
      <span>{{ sheet.name }} · {{ sheet.count }} 条</span>
    </label>
    <AppButton
      variant="secondary" :disabled="disabled || checked.length === 0"
      @click="emit('apply', sheets.filter((sheet) => checked.includes(sheet.name)))"
    >
      预览所选工作表
    </AppButton>
  </fieldset>
</template>

<style scoped>
.roster-worksheet-picker { display: grid; gap: 8px; justify-items: start; min-width: 0; margin: 0; }
.roster-worksheet-picker label { display: flex; gap: 8px; align-items: baseline; overflow-wrap: anywhere; }
</style>
