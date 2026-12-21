export const GENUI_MAX_SOURCE_BYTES = 65_536;
export const GENUI_MAX_NODES = 300;
export const GENUI_MAX_DEPTH = 12;
export const GENUI_MAX_EVAL_STEPS = 500;
export const GENUI_MAX_TABLE_ROWS = 200;
export const GENUI_TABLE_PAGE_SIZE = 20;

export const GENUI_COMPONENT_TYPES = [
  // Layout (6)
  'Stack',
  'Grid',
  'Card',
  'Tabs',
  'Tab',
  'Accordion',
  'AccordionItem',
  'Divider',
  // Info & Comparison (6)
  'Header',
  'Text',
  'Badge',
  'MetricGrid',
  'Metric',
  'KeyValueList',
  'KeyValue',
  'Callout',
  // Data & Charts (6)
  'DataTable',
  'Col',
  'Series',
  'BarChart',
  'LineChart',
  'PieChart',
  'ComboChart',
  'Sparkline',
  // Interactive Local State & Follow-up (4)
  'Slider',
  'Toggle',
  'SegmentedControl',
  'ActionButton'
] as const;

export type GenUIComponentType = (typeof GENUI_COMPONENT_TYPES)[number];

export const GENUI_COMPONENT_TYPE_SET: ReadonlySet<string> = new Set(GENUI_COMPONENT_TYPES);

/** Canonical alias map so standard OpenUI / A2UI basic names resolve seamlessly into AgentDock's whitelist. */
export const GENUI_COMPONENT_ALIASES: Readonly<Record<string, GenUIComponentType>> = {
  Column: 'Stack',
  Row: 'Stack',
  VStack: 'Stack',
  HStack: 'Stack',
  Section: 'Card',
  CardHeader: 'Header',
  Heading: 'Header',
  TextContent: 'Text',
  Paragraph: 'Text',
  Markdown: 'Text',
  Tag: 'Badge',
  Chip: 'Badge',
  Pill: 'Badge',
  Stat: 'Metric',
  KPI: 'Metric',
  MetricCard: 'Metric',
  Stats: 'MetricGrid',
  Metrics: 'MetricGrid',
  KeyValuePairs: 'KeyValueList',
  DescriptionList: 'KeyValueList',
  Alert: 'Callout',
  Notice: 'Callout',
  Separator: 'Divider',
  Table: 'DataTable',
  AreaChart: 'LineChart',
  DonutChart: 'PieChart',
  ComposedChart: 'ComboChart',
  Switch: 'Toggle',
  Checkbox: 'Toggle',
  Segmented: 'SegmentedControl',
  Button: 'ActionButton'
};

export type GenUIProtocol = 'openui' | 'a2ui-openui' | 'a2ui-v1' | 'a2ui-express';
export type GenUIInputFormat = 'openui' | 'a2ui';

export type GenUITone = 'neutral' | 'positive' | 'negative' | 'warning' | 'info';

export type GenUIActionDescriptor =
  | { kind: 'set_state'; target: string; value: unknown }
  | { kind: 'reset_state'; targets: string[] }
  | { kind: 'follow_up'; message: string; label?: string }
  | { kind: 'open_url'; url: string };

export interface GenUINode {
  id: string;
  type: GenUIComponentType;
  props: Record<string, unknown>;
  children?: GenUINode[];
  partial?: boolean;
  /** Unresolved forward reference during streaming; rendered as a subtle placeholder bar. */
  placeholder?: boolean;
  placeholderRef?: string;
}

export interface GenUISurfaceIR {
  surfaceId: string;
  protocol: GenUIProtocol;
  root: GenUINode | null;
  /** Default state values extracted from declarations (`$var` -> value). */
  stateDefaults: Record<string, unknown>;
  /** Effective state values after applying user overrides. */
  stateValues: Record<string, unknown>;
  /** True while streaming or when unresolved forward refs remain. */
  partial: boolean;
  unresolved: string[];
  truncated: boolean;
  truncatedReason?: string;
  errors: string[];
  nodeCount: number;
}

export interface GenUIParseOptions {
  isStreaming?: boolean;
  /** User-modified reactive state (`$var` -> value) preserved across incremental parses. */
  state?: Record<string, unknown>;
  surfaceId?: string;
}

export interface GenUIChartSeries {
  name: string;
  values: number[];
  /** Optional series chart kind for ComboChart (`bar` or `line`). */
  type?: 'bar' | 'line';
}
