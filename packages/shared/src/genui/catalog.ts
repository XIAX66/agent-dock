import {
  action,
  createLibrary,
  defineComponent,
  markReactive,
  type Library,
  type LibraryJSONSchema
} from '@openuidev/lang-core';
import { z } from 'zod/v4';
import {
  GENUI_COMPONENT_ALIASES,
  GENUI_COMPONENT_TYPE_SET,
  type GenUIComponentType
} from './types.js';

function reactiveSchema<T extends z.ZodType>(schema: T): T {
  markReactive(schema);
  return schema;
}

const anyNode = z.any();
const anyNodeArray = z.array(anyNode);
const toneEnum = z.enum(['neutral', 'positive', 'negative', 'warning', 'info']);

// ============================================================================
// Whitelisted AgentDock v2 GenUI Component Catalog (22 primary + 6 data nodes)
// ============================================================================

const StackComp = defineComponent({
  name: 'Stack',
  description: 'Vertical or horizontal flex container with restrained spacing.',
  props: z.object({
    children: anyNodeArray.default([]),
    direction: z.enum(['column', 'row', 'vertical', 'horizontal']).optional(),
    gap: z.enum(['xs', 'sm', 'md', 'lg', 's', 'm', 'l']).optional(),
    align: z.enum(['start', 'center', 'end', 'stretch']).optional()
  }),
  component: null
});

const ColumnAliasComp = defineComponent({
  name: 'Column',
  description: 'Alias for vertical Stack.',
  props: z.object({
    children: anyNodeArray.default([]),
    gap: z.enum(['xs', 'sm', 'md', 'lg', 's', 'm', 'l']).optional()
  }),
  component: null
});

const RowAliasComp = defineComponent({
  name: 'Row',
  description: 'Alias for horizontal Stack.',
  props: z.object({
    children: anyNodeArray.default([]),
    gap: z.enum(['xs', 'sm', 'md', 'lg', 's', 'm', 'l']).optional()
  }),
  component: null
});

const GridComp = defineComponent({
  name: 'Grid',
  description: '1-4 column responsive grid (collapses to 1 column on <640px).',
  props: z.object({
    children: anyNodeArray.default([]),
    columns: z.union([z.number(), z.string()]).optional(),
    gap: z.enum(['xs', 'sm', 'md', 'lg', 's', 'm', 'l']).optional()
  }),
  component: null
});

const CardComp = defineComponent({
  name: 'Card',
  description: 'Restrained hairline surface container (no nested heavy shadows).',
  props: z.object({
    children: anyNodeArray.default([]),
    title: z.string().optional(),
    subtitle: z.string().optional(),
    variant: z.enum(['flat', 'subtle', 'outlined']).optional()
  }),
  component: null
});

const TabComp = defineComponent({
  name: 'Tab',
  description: 'Single tab entry inside Tabs.',
  props: z.object({
    label: z.string(),
    content: anyNode.optional(),
    badge: z.union([z.string(), z.number()]).optional()
  }),
  component: null
});

const TabsComp = defineComponent({
  name: 'Tabs',
  description: 'Local-state tabbed panel container.',
  props: z.object({
    tabs: anyNodeArray.default([]),
    defaultIndex: z.number().optional()
  }),
  component: null
});

const AccordionItemComp = defineComponent({
  name: 'AccordionItem',
  description: 'Collapsible section inside Accordion.',
  props: z.object({
    title: z.string(),
    content: anyNode.optional(),
    defaultOpen: z.boolean().optional(),
    summary: z.string().optional()
  }),
  component: null
});

const AccordionComp = defineComponent({
  name: 'Accordion',
  description: 'Collapsible list of detail sections.',
  props: z.object({
    items: anyNodeArray.default([]),
    allowMultiple: z.boolean().optional()
  }),
  component: null
});

const DividerComp = defineComponent({
  name: 'Divider',
  description: 'Subtle hairline divider with optional label.',
  props: z.object({
    label: z.string().optional()
  }),
  component: null
});

const HeaderComp = defineComponent({
  name: 'Header',
  description: 'Section header with title, optional subtitle, and optional badge.',
  props: z.object({
    title: z.union([z.string(), z.number()]),
    subtitle: z.union([z.string(), z.number()]).optional(),
    badge: z.union([z.string(), z.number()]).optional()
  }),
  component: null
});

const CardHeaderAliasComp = defineComponent({
  name: 'CardHeader',
  description: 'Alias for Header.',
  props: z.object({
    title: z.union([z.string(), z.number()]),
    subtitle: z.union([z.string(), z.number()]).optional()
  }),
  component: null
});

const TextComp = defineComponent({
  name: 'Text',
  description: 'Body, muted, caption, code, or emphasized text block.',
  props: z.object({
    content: z.union([z.string(), z.number(), z.boolean()]),
    variant: z.string().optional()
  }),
  component: null
});

const TextContentAliasComp = defineComponent({
  name: 'TextContent',
  description: 'Alias for Text.',
  props: z.object({
    content: z.union([z.string(), z.number(), z.boolean()]),
    variant: z.string().optional()
  }),
  component: null
});

const BadgeComp = defineComponent({
  name: 'Badge',
  description: 'Semantic pill badge.',
  props: z.object({
    label: z.union([z.string(), z.number()]),
    tone: toneEnum.optional()
  }),
  component: null
});

const MetricComp = defineComponent({
  name: 'Metric',
  description: 'Single KPI metric cell with value, optional sub/delta, and tone.',
  props: z.object({
    label: z.union([z.string(), z.number()]),
    value: z.union([z.string(), z.number()]),
    sub: z.union([z.string(), z.number()]).optional(),
    tone: toneEnum.optional()
  }),
  component: null
});

const MetricGridComp = defineComponent({
  name: 'MetricGrid',
  description: 'Frameless KPI metric strip (collapses to 2x2 on mobile).',
  props: z.object({
    items: anyNodeArray.default([]),
    columns: z.number().optional()
  }),
  component: null
});

const KeyValueComp = defineComponent({
  name: 'KeyValue',
  description: 'Single key-value row.',
  props: z.object({
    key: z.union([z.string(), z.number()]),
    value: z.union([z.string(), z.number(), z.boolean()]),
    hint: z.string().optional()
  }),
  component: null
});

const KeyValueListComp = defineComponent({
  name: 'KeyValueList',
  description: 'Compact key-value specification list.',
  props: z.object({
    items: anyNodeArray.default([]),
    title: z.string().optional()
  }),
  component: null
});

const CalloutComp = defineComponent({
  name: 'Callout',
  description: 'Restrained left-accent callout block (amber warning/highlight or semantic tone).',
  props: z.object({
    title: z.string(),
    body: z.union([z.string(), z.number()]).optional(),
    tone: z.enum(['note', 'tip', 'important', 'warning', 'caution', 'info', 'positive', 'negative', 'neutral']).optional()
  }),
  component: null
});

const ColComp = defineComponent({
  name: 'Col',
  description: 'Columnar data definition for DataTable/Table.',
  props: z.object({
    label: z.string(),
    values: z.array(z.any()).default([]),
    type: z.enum(['string', 'number', 'currency', 'percent', 'badge']).optional()
  }),
  component: null
});

const DataTableComp = defineComponent({
  name: 'DataTable',
  description: 'Interactive client-sortable & searchable table with horizontal scroll.',
  props: z.object({
    columns: z.array(z.any()).default([]),
    rows: z.array(z.any()).optional(),
    title: z.string().optional(),
    searchable: z.boolean().optional()
  }),
  component: null
});

const TableAliasComp = defineComponent({
  name: 'Table',
  description: 'Alias for DataTable (supports columnar [Col(...)] or headers + rows).',
  props: z.object({
    columns: z.array(z.any()).default([]),
    rows: z.array(z.any()).optional(),
    title: z.string().optional()
  }),
  component: null
});

const SeriesComp = defineComponent({
  name: 'Series',
  description: 'Named numeric data series for charts.',
  props: z.object({
    name: z.string(),
    values: z.array(z.any()).default([]),
    type: z.enum(['bar', 'line']).optional()
  }),
  component: null
});

const BarChartComp = defineComponent({
  name: 'BarChart',
  description: 'Lazy-loaded ECharts bar chart.',
  props: z.object({
    categories: z.array(z.any()).default([]),
    series: z.array(z.any()).default([]),
    title: z.string().optional(),
    stacked: z.boolean().optional(),
    horizontal: z.boolean().optional(),
    unit: z.string().optional()
  }),
  component: null
});

const LineChartComp = defineComponent({
  name: 'LineChart',
  description: 'Lazy-loaded ECharts line or area chart.',
  props: z.object({
    categories: z.array(z.any()).default([]),
    series: z.array(z.any()).default([]),
    title: z.string().optional(),
    area: z.boolean().optional(),
    smooth: z.boolean().optional(),
    unit: z.string().optional()
  }),
  component: null
});

const AreaChartAliasComp = defineComponent({
  name: 'AreaChart',
  description: 'Alias for LineChart with area fill enabled.',
  props: z.object({
    categories: z.array(z.any()).default([]),
    series: z.array(z.any()).default([]),
    title: z.string().optional(),
    smooth: z.boolean().optional(),
    unit: z.string().optional()
  }),
  component: null
});

const PieChartComp = defineComponent({
  name: 'PieChart',
  description: 'Lazy-loaded ECharts pie or donut chart.',
  props: z.object({
    labels: z.array(z.any()).default([]),
    values: z.array(z.any()).optional(),
    title: z.string().optional(),
    donut: z.boolean().optional(),
    unit: z.string().optional()
  }),
  component: null
});

const ComboChartComp = defineComponent({
  name: 'ComboChart',
  description: 'Lazy-loaded ECharts bar + line combination chart.',
  props: z.object({
    categories: z.array(z.any()).default([]),
    series: z.array(z.any()).default([]),
    title: z.string().optional(),
    unit: z.string().optional()
  }),
  component: null
});

const SparklineComp = defineComponent({
  name: 'Sparkline',
  description: 'Compact inline SVG trend line.',
  props: z.object({
    values: z.array(z.any()).default([]),
    label: z.string().optional(),
    tone: toneEnum.optional(),
    unit: z.string().optional()
  }),
  component: null
});

const SliderComp = defineComponent({
  name: 'Slider',
  description: 'Local $state numeric slider control (0 LLM turns).',
  props: z.object({
    label: z.string(),
    value: reactiveSchema(z.any()),
    min: z.number().optional(),
    max: z.number().optional(),
    step: z.number().optional(),
    unit: z.string().optional()
  }),
  component: null
});

const ToggleComp = defineComponent({
  name: 'Toggle',
  description: 'Local $state boolean toggle switch (0 LLM turns).',
  props: z.object({
    label: z.string(),
    value: reactiveSchema(z.any()),
    description: z.string().optional()
  }),
  component: null
});

const SegmentedControlComp = defineComponent({
  name: 'SegmentedControl',
  description: 'Local $state segmented selector (replaces native select, 0 LLM turns).',
  props: z.object({
    label: z.string(),
    value: reactiveSchema(z.any()),
    options: z.array(z.any()).default([])
  }),
  component: null
});

const ActionButtonComp = defineComponent({
  name: 'ActionButton',
  description: 'Local state action or transparent plaintext follow-up message button.',
  props: z.object({
    label: z.string(),
    action: z.union([action(), z.string(), z.any()]).optional(),
    variant: z.enum(['default', 'primary', 'subtle']).optional(),
    hint: z.string().optional()
  }),
  component: null
});

const ButtonAliasComp = defineComponent({
  name: 'Button',
  description: 'Alias for ActionButton.',
  props: z.object({
    label: z.string(),
    action: z.union([action(), z.string(), z.any()]).optional(),
    variant: z.enum(['default', 'primary', 'subtle']).optional(),
    hint: z.string().optional()
  }),
  component: null
});

export const genUiLibrary: Library = createLibrary({
  id: 'agentdock:genui-v2',
  root: 'Stack',
  components: [
    StackComp,
    ColumnAliasComp,
    RowAliasComp,
    GridComp,
    CardComp,
    TabsComp,
    TabComp,
    AccordionComp,
    AccordionItemComp,
    DividerComp,
    HeaderComp,
    CardHeaderAliasComp,
    TextComp,
    TextContentAliasComp,
    BadgeComp,
    MetricGridComp,
    MetricComp,
    KeyValueListComp,
    KeyValueComp,
    CalloutComp,
    DataTableComp,
    TableAliasComp,
    ColComp,
    SeriesComp,
    BarChartComp,
    LineChartComp,
    AreaChartAliasComp,
    PieChartComp,
    ComboChartComp,
    SparklineComp,
    SliderComp,
    ToggleComp,
    SegmentedControlComp,
    ActionButtonComp,
    ButtonAliasComp
  ]
});

let cachedJsonSchema: LibraryJSONSchema | null = null;

export function getGenUiJsonSchema(): LibraryJSONSchema {
  if (!cachedJsonSchema) {
    cachedJsonSchema = genUiLibrary.toJSONSchema();
  }
  return cachedJsonSchema;
}

export function canonicalizeComponentType(rawName: string): GenUIComponentType | null {
  if (GENUI_COMPONENT_TYPE_SET.has(rawName)) {
    return rawName as GenUIComponentType;
  }
  const alias = GENUI_COMPONENT_ALIASES[rawName];
  if (alias) return alias;
  return null;
}
