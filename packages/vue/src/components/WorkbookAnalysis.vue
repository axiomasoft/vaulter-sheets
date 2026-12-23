<script setup lang="ts">
import { computed } from 'vue'
import type {
  AccessibleChartTable,
  ChartLayout,
  PivotResult,
  PrintPlanResult,
} from '@vaulter/sheets-runtime/browser'

const props = withDefaults(
  defineProps<{
    pivot?: PivotResult | null
    chart?: ChartLayout | null
    accessibleTable?: AccessibleChartTable | null
    printPlan?: PrintPlanResult | null
    showPivot?: boolean
    showChart?: boolean
    showPrint?: boolean
  }>(),
  {
    pivot: null,
    chart: null,
    accessibleTable: null,
    printPlan: null,
    showPivot: true,
    showChart: true,
    showPrint: true,
  },
)

const isPivotVisible = computed(() => props.showPivot && props.pivot !== null)
const isChartVisible = computed(() => props.showChart && props.chart !== null)
const isPrintVisible = computed(() => props.showPrint && props.printPlan !== null)
</script>

<template>
  <aside
    v-if="isPivotVisible || isChartVisible || isPrintVisible"
    class="vaulter-workbook-analysis"
    aria-label="Workbook analysis"
  >
    <section v-if="isPivotVisible && pivot" data-testid="pivot-summary">
      <h3>Pivot ({{ pivot.aggregation }})</h3>
      <p v-if="pivot.stale" role="alert" data-testid="pivot-stale-warning">
        Pivot cache is stale for marker {{ pivot.marker }}.
      </p>
      <p>SUM: {{ pivot.total.sum }} · COUNT: {{ pivot.total.count }}</p>
      <p v-if="pivot.total.excludedTextCount > 0" data-testid="pivot-excluded-text">
        Excluded text values: {{ pivot.total.excludedTextCount }}
      </p>
    </section>

    <section v-if="isChartVisible && chart" data-testid="chart-summary">
      <h3>{{ chart.title }} ({{ chart.type }})</h3>
      <p>
        Range: {{ chart.minValue }} .. {{ chart.maxValue }} {{ chart.unit }}
        <span v-if="chart.zeroAxisVisible">· zero axis visible</span>
      </p>
      <table v-if="accessibleTable" data-testid="chart-accessible-table">
        <caption>{{ accessibleTable.caption }}</caption>
        <thead>
          <tr>
            <th>{{ accessibleTable.columns[0] }}</th>
            <th>{{ accessibleTable.columns[1] }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(row, idx) in accessibleTable.rows" :key="idx">
            <td>{{ row.category }}</td>
            <td>{{ row.displayValue }}</td>
          </tr>
        </tbody>
      </table>
    </section>

    <section v-if="isPrintVisible && printPlan" data-testid="print-plan-summary">
      <h3>Print plan ({{ printPlan.unit }}, {{ printPlan.fontSetId }})</h3>
      <p v-if="printPlan.ok">
        Pages: {{ printPlan.pages.length }} · Order: {{ printPlan.order }}
      </p>
      <p v-else role="alert" data-testid="print-plan-error">
        {{ printPlan.error }}: {{ printPlan.message }}
      </p>
    </section>
  </aside>
</template>
