import { walkAST, type ASTNode } from '@openuidev/lang-core';
import { GENUI_MAX_EVAL_STEPS, type GenUIActionDescriptor } from './types.js';

export class GenUISecurityError extends Error {
  constructor(
    public readonly code:
      | 'FORBIDDEN_PROPERTY'
      | 'FORBIDDEN_COMPONENT'
      | 'FORBIDDEN_FUNCTION'
      | 'EVAL_BUDGET_EXCEEDED'
      | 'UNSAFE_URL',
    message: string
  ) {
    super(message);
    this.name = 'GenUISecurityError';
  }
}

/** Blocked property & identifier names that could touch JS prototypes or host globals. */
export const FORBIDDEN_PROP_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'prototype',
  'constructor',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
  'window',
  'globalThis',
  'document',
  'self',
  'top',
  'parent',
  'frames',
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'EventSource',
  'eval',
  'Function',
  'process',
  'require',
  'module',
  'exports',
  'localStorage',
  'sessionStorage',
  'indexedDB',
  'cookie',
  'importScripts'
]);

/** Explicitly banned component names (security & approval isolation boundary). */
export const FORBIDDEN_COMPONENT_NAMES: ReadonlySet<string> = new Set([
  'RawHtml',
  'Html',
  'HTML',
  'Script',
  'Iframe',
  'IFrame',
  'ExternalFetch',
  'Fetch',
  'PasswordInput',
  'ConfirmAction',
  'ConfirmActionCard',
  'AskUserQuestion',
  'AskUserQuestionCard',
  'ArbitraryShellButton',
  'ShellButton',
  'ExecButton',
  'Query',
  'Mutation'
]);

/** Pure whitelisted expression functions permitted in GenUI reactive formulas. */
export const ALLOWED_PURE_FUNCTIONS: ReadonlySet<string> = new Set([
  'count',
  'length',
  'first',
  'last',
  'sum',
  'avg',
  'min',
  'max',
  'sort',
  'filter',
  'round',
  'abs',
  'floor',
  'ceil',
  'clamp',
  'formatnumber',
  'percent',
  'each'
]);

/** Allowed declarative action calls inside ActionButton. */
export const ALLOWED_ACTION_CALLS: ReadonlySet<string> = new Set([
  'action',
  'set',
  'reset',
  'toassistant',
  'askfollowup',
  'followup',
  'openurl'
]);

export function isForbiddenKey(key: string): boolean {
  const normalized = key.startsWith('$') ? key.slice(1) : key;
  return FORBIDDEN_PROP_KEYS.has(key) || FORBIDDEN_PROP_KEYS.has(normalized);
}

/** Allow only http://, https://, or single-leading-slash relative paths. */
export function isSafeGenUiHref(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  // Reject control chars or whitespace tricks before protocol
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return false;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function normalizeStateKey(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.startsWith('$') ? trimmed : `$${trimmed}`;
}

/**
 * Static AST safety audit before any runtime evaluation:
 * - Blocks prototype/global property traversal (`__proto__`, `constructor`, `prototype`, `window`, `document`, `fetch`, etc.);
 * - Blocks forbidden components/functions (`RawHtml`, `Script`, `Iframe`, `ConfirmActionCard`, `Query`, `Mutation`);
 * - Bounds total AST nodes inspected.
 */
export function assertSafeAst(node: ASTNode, maxNodes = GENUI_MAX_EVAL_STEPS): void {
  let visited = 0;
  walkAST(node, current => {
    visited += 1;
    if (visited > maxNodes) {
      throw new GenUISecurityError('EVAL_BUDGET_EXCEEDED', `Expression AST exceeded ${maxNodes} node limit`);
    }
    switch (current.k) {
      case 'Member':
        if (isForbiddenKey(current.field)) {
          throw new GenUISecurityError('FORBIDDEN_PROPERTY', `Blocked unsafe property access ".${current.field}"`);
        }
        break;
      case 'Ref':
        if (isForbiddenKey(current.n)) {
          throw new GenUISecurityError('FORBIDDEN_PROPERTY', `Blocked unsafe identifier "${current.n}"`);
        }
        break;
      case 'StateRef':
        if (isForbiddenKey(current.n)) {
          throw new GenUISecurityError('FORBIDDEN_PROPERTY', `Blocked unsafe state identifier "${current.n}"`);
        }
        break;
      case 'Obj':
        for (const [key] of current.entries) {
          if (isForbiddenKey(key)) {
            throw new GenUISecurityError('FORBIDDEN_PROPERTY', `Blocked unsafe object key "${key}"`);
          }
        }
        break;
      case 'Comp': {
        if (FORBIDDEN_COMPONENT_NAMES.has(current.name)) {
          throw new GenUISecurityError('FORBIDDEN_COMPONENT', `Blocked disallowed component "${current.name}"`);
        }
        if (current.fn) {
          const lower = current.name.toLowerCase();
          if (!ALLOWED_PURE_FUNCTIONS.has(lower) && !ALLOWED_ACTION_CALLS.has(lower)) {
            throw new GenUISecurityError('FORBIDDEN_FUNCTION', `Blocked unknown function "@${current.name}"`);
          }
        }
        break;
      }
      case 'RuntimeRef':
        throw new GenUISecurityError('FORBIDDEN_COMPONENT', `Blocked disallowed runtime ref "${current.n}"`);
      default:
        break;
    }
  });
}

function toSafeNumber(val: unknown): number {
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  if (typeof val === 'string') {
    const parsed = Number(val);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  if (typeof val === 'boolean') return val ? 1 : 0;
  return 0;
}

function safeReadOwnProperty(target: unknown, key: string): unknown {
  if (isForbiddenKey(key)) {
    throw new GenUISecurityError('FORBIDDEN_PROPERTY', `Blocked unsafe property access "${key}"`);
  }
  if (target == null) return null;
  if (typeof target === 'string') {
    return key === 'length' ? target.length : null;
  }
  if (Array.isArray(target)) {
    if (key === 'length') return target.length;
    if (/^(0|[1-9]\d*)$/.test(key)) {
      const idx = Number(key);
      return idx >= 0 && idx < target.length ? target[idx] : null;
    }
    return target.map(item => safeReadOwnProperty(item, key));
  }
  if (typeof target === 'object') {
    if (!Object.prototype.hasOwnProperty.call(target, key)) return null;
    return (target as Record<string, unknown>)[key];
  }
  return null;
}

function safeResolveFieldPath(obj: unknown, path: string): unknown {
  if (!path || obj == null) return null;
  const segments = path.split('.');
  let cur: unknown = obj;
  for (const segment of segments) {
    cur = safeReadOwnProperty(cur, segment);
    if (cur == null) return null;
  }
  return cur;
}

export interface SafeEvalContext {
  getState: (name: string) => unknown;
  resolveRef: (name: string) => unknown;
  extraScope?: Record<string, unknown>;
}

export interface EvalBudget {
  steps: number;
  maxSteps: number;
}

export function createEvalBudget(maxSteps = GENUI_MAX_EVAL_STEPS): EvalBudget {
  return { steps: 0, maxSteps };
}

function tickBudget(budget: EvalBudget): void {
  budget.steps += 1;
  if (budget.steps > budget.maxSteps) {
    throw new GenUISecurityError('EVAL_BUDGET_EXCEEDED', `Expression exceeded ${budget.maxSteps} evaluation steps`);
  }
}

function evalPureFunction(
  name: string,
  args: unknown[],
  rawArgs: ASTNode[],
  context: SafeEvalContext,
  budget: EvalBudget
): unknown {
  const lower = name.toLowerCase();
  const numArray = (val: unknown): number[] =>
    Array.isArray(val) ? val.map(toSafeNumber) : [toSafeNumber(val)];

  switch (lower) {
    case 'count':
    case 'length': {
      const v = args[0];
      if (Array.isArray(v) || typeof v === 'string') return v.length;
      return 0;
    }
    case 'first':
      return Array.isArray(args[0]) ? (args[0][0] ?? null) : null;
    case 'last':
      return Array.isArray(args[0]) ? (args[0][args[0].length - 1] ?? null) : null;
    case 'sum': {
      const nums = Array.isArray(args[0]) ? args[0].map(toSafeNumber) : args.map(toSafeNumber);
      return nums.reduce((acc, n) => acc + n, 0);
    }
    case 'avg': {
      const nums = Array.isArray(args[0]) ? args[0].map(toSafeNumber) : args.map(toSafeNumber);
      return nums.length ? nums.reduce((acc, n) => acc + n, 0) / nums.length : 0;
    }
    case 'min': {
      const nums = Array.isArray(args[0]) ? args[0].map(toSafeNumber) : args.map(toSafeNumber);
      return nums.length ? Math.min(...nums) : 0;
    }
    case 'max': {
      const nums = Array.isArray(args[0]) ? args[0].map(toSafeNumber) : args.map(toSafeNumber);
      return nums.length ? Math.max(...nums) : 0;
    }
    case 'round': {
      const decimals = args[1] != null ? Math.min(Math.max(Math.trunc(toSafeNumber(args[1])), 0), 8) : 0;
      const factor = Math.pow(10, decimals);
      const apply = (v: unknown): unknown =>
        Array.isArray(v) ? v.map(apply) : Math.round(toSafeNumber(v) * factor) / factor;
      return apply(args[0]);
    }
    case 'abs': {
      const apply = (v: unknown): unknown => (Array.isArray(v) ? v.map(apply) : Math.abs(toSafeNumber(v)));
      return apply(args[0]);
    }
    case 'floor': {
      const apply = (v: unknown): unknown => (Array.isArray(v) ? v.map(apply) : Math.floor(toSafeNumber(v)));
      return apply(args[0]);
    }
    case 'ceil': {
      const apply = (v: unknown): unknown => (Array.isArray(v) ? v.map(apply) : Math.ceil(toSafeNumber(v)));
      return apply(args[0]);
    }
    case 'clamp': {
      const val = toSafeNumber(args[0]);
      const lo = toSafeNumber(args[1]);
      const hi = toSafeNumber(args[2]);
      return Math.min(Math.max(val, Math.min(lo, hi)), Math.max(lo, hi));
    }
    case 'formatnumber': {
      const n = toSafeNumber(args[0]);
      const decimals = args[1] != null ? Math.min(Math.max(Math.trunc(toSafeNumber(args[1])), 0), 6) : undefined;
      return decimals !== undefined
        ? n.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals })
        : n.toLocaleString('en-US');
    }
    case 'percent': {
      const part = toSafeNumber(args[0]);
      const total = toSafeNumber(args[1]);
      const decimals = args[2] != null ? Math.min(Math.max(Math.trunc(toSafeNumber(args[2])), 0), 4) : 1;
      if (total === 0) return '0%';
      const pct = (part / total) * 100;
      return `${Number(pct.toFixed(decimals))}%`;
    }
    case 'sort': {
      const arr = args[0];
      if (!Array.isArray(arr)) return [];
      const field = String(args[1] ?? '');
      const desc = String(args[2] ?? 'asc').toLowerCase() === 'desc';
      return [...arr].sort((a, b) => {
        tickBudget(budget);
        const av = field ? safeResolveFieldPath(a, field) : a;
        const bv = field ? safeResolveFieldPath(b, field) : b;
        const aNum = typeof av === 'number' || (typeof av === 'string' && av.trim() !== '' && Number.isFinite(Number(av)));
        const bNum = typeof bv === 'number' || (typeof bv === 'string' && bv.trim() !== '' && Number.isFinite(Number(bv)));
        if (aNum && bNum) {
          const diff = toSafeNumber(av) - toSafeNumber(bv);
          return desc ? -diff : diff;
        }
        const cmp = String(av ?? '').localeCompare(String(bv ?? ''));
        return desc ? -cmp : cmp;
      });
    }
    case 'filter': {
      const arr = args[0];
      if (!Array.isArray(arr)) return [];
      const field = String(args[1] ?? '');
      const op = String(args[2] ?? '==');
      const target = args[3];
      return arr.filter(item => {
        tickBudget(budget);
        const val = field ? safeResolveFieldPath(item, field) : item;
        switch (op) {
          case '==':
            return val == target;
          case '!=':
            return val != target;
          case '>':
            return toSafeNumber(val) > toSafeNumber(target);
          case '<':
            return toSafeNumber(val) < toSafeNumber(target);
          case '>=':
            return toSafeNumber(val) >= toSafeNumber(target);
          case '<=':
            return toSafeNumber(val) <= toSafeNumber(target);
          case 'contains':
            return String(val ?? '').toLowerCase().includes(String(target ?? '').toLowerCase());
          default:
            return false;
        }
      });
    }
    case 'each': {
      const arr = safeEvaluateAst(rawArgs[0]!, context, budget);
      if (!Array.isArray(arr) || rawArgs.length < 3) return [];
      const varNameNode = rawArgs[1]!;
      const varName = varNameNode.k === 'Str' ? varNameNode.v : varNameNode.k === 'Ref' ? varNameNode.n : '';
      if (!varName || isForbiddenKey(varName)) return [];
      const template = rawArgs[2]!;
      const capped = arr.slice(0, 200);
      return capped.map(item => {
        tickBudget(budget);
        return safeEvaluateAst(
          template,
          {
            ...context,
            extraScope: { ...(context.extraScope ?? {}), [varName]: item }
          },
          budget
        );
      });
    }
    default: {
      void numArray;
      throw new GenUISecurityError('FORBIDDEN_FUNCTION', `Blocked unknown function "${name}"`);
    }
  }
}

function evalActionNode(node: Extract<ASTNode, { k: 'Comp' }>, context: SafeEvalContext, budget: EvalBudget): GenUIActionDescriptor[] {
  const lower = node.name.toLowerCase();
  if (lower === 'action') {
    const first = node.args[0];
    if (!first) return [];
    const list = first.k === 'Arr' ? first.els : node.args;
    const steps: GenUIActionDescriptor[] = [];
    for (const item of list) {
      if (item.k === 'Comp') {
        steps.push(...evalActionNode(item, context, budget));
      }
    }
    return steps;
  }
  if (lower === 'set') {
    const targetArg = node.args[0];
    const valueArg = node.args[1];
    if (!targetArg || !valueArg) return [];
    const target =
      targetArg.k === 'StateRef'
        ? targetArg.n
        : targetArg.k === 'Ref'
          ? normalizeStateKey(targetArg.n)
          : targetArg.k === 'Str'
            ? normalizeStateKey(targetArg.v)
            : '';
    if (!target || isForbiddenKey(target)) {
      throw new GenUISecurityError('FORBIDDEN_PROPERTY', `Blocked unsafe state target "${target}"`);
    }
    const value = safeEvaluateAst(valueArg, context, budget);
    return [{ kind: 'set_state', target, value }];
  }
  if (lower === 'reset') {
    const targets: string[] = [];
    for (const arg of node.args) {
      const target =
        arg.k === 'StateRef'
          ? arg.n
          : arg.k === 'Ref'
            ? normalizeStateKey(arg.n)
            : arg.k === 'Str'
              ? normalizeStateKey(arg.v)
              : '';
      if (target && !isForbiddenKey(target)) targets.push(target);
    }
    return [{ kind: 'reset_state', targets }];
  }
  if (lower === 'toassistant' || lower === 'askfollowup' || lower === 'followup') {
    const evaluated = node.args.map(arg => safeEvaluateAst(arg, context, budget));
    const message = String(evaluated[0] ?? '').trim();
    const label = evaluated[1] != null ? String(evaluated[1]).trim() : undefined;
    if (!message) return [];
    return [{ kind: 'follow_up', message, ...(label ? { label } : {}) }];
  }
  if (lower === 'openurl') {
    const rawUrl = node.args[0] ? safeEvaluateAst(node.args[0], context, budget) : '';
    if (!isSafeGenUiHref(rawUrl)) {
      throw new GenUISecurityError('UNSAFE_URL', `Blocked unsafe URL "${String(rawUrl)}"`);
    }
    return [{ kind: 'open_url', url: rawUrl.trim() }];
  }
  return [];
}

/**
 * Sandboxed AST evaluator with strict own-property access, forbidden-key blocking,
 * and bounded step budget (max 500 steps). Never invokes eval/Function or reads prototypes.
 */
export function safeEvaluateAst(
  node: ASTNode,
  context: SafeEvalContext,
  budget: EvalBudget = createEvalBudget()
): unknown {
  tickBudget(budget);

  switch (node.k) {
    case 'Str':
    case 'Num':
    case 'Bool':
      return node.v;
    case 'Null':
    case 'Ph':
      return null;
    case 'StateRef': {
      if (isForbiddenKey(node.n)) {
        throw new GenUISecurityError('FORBIDDEN_PROPERTY', `Blocked unsafe state reference "${node.n}"`);
      }
      if (context.extraScope && Object.prototype.hasOwnProperty.call(context.extraScope, node.n)) {
        return context.extraScope[node.n];
      }
      return context.getState(node.n);
    }
    case 'Ref': {
      if (isForbiddenKey(node.n)) {
        throw new GenUISecurityError('FORBIDDEN_PROPERTY', `Blocked unsafe reference "${node.n}"`);
      }
      if (context.extraScope && Object.prototype.hasOwnProperty.call(context.extraScope, node.n)) {
        return context.extraScope[node.n];
      }
      return context.resolveRef(node.n);
    }
    case 'RuntimeRef':
      throw new GenUISecurityError('FORBIDDEN_COMPONENT', `Blocked disallowed runtime ref "${node.n}"`);
    case 'Arr':
      return node.els.map(el => safeEvaluateAst(el, context, budget));
    case 'Obj': {
      const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      for (const [k, v] of node.entries) {
        if (isForbiddenKey(k)) {
          throw new GenUISecurityError('FORBIDDEN_PROPERTY', `Blocked unsafe object key "${k}"`);
        }
        out[k] = safeEvaluateAst(v, context, budget);
      }
      return { ...out };
    }
    case 'BinOp': {
      if (node.op === '&&') {
        const left = safeEvaluateAst(node.left, context, budget);
        return left ? safeEvaluateAst(node.right, context, budget) : left;
      }
      if (node.op === '||') {
        const left = safeEvaluateAst(node.left, context, budget);
        return left ? left : safeEvaluateAst(node.right, context, budget);
      }
      const left = safeEvaluateAst(node.left, context, budget);
      const right = safeEvaluateAst(node.right, context, budget);
      switch (node.op) {
        case '+':
          if (typeof left === 'string' || typeof right === 'string') {
            return String(left ?? '') + String(right ?? '');
          }
          return toSafeNumber(left) + toSafeNumber(right);
        case '-':
          return toSafeNumber(left) - toSafeNumber(right);
        case '*':
          return toSafeNumber(left) * toSafeNumber(right);
        case '/': {
          const denom = toSafeNumber(right);
          return denom === 0 ? 0 : toSafeNumber(left) / denom;
        }
        case '%': {
          const denom = toSafeNumber(right);
          return denom === 0 ? 0 : toSafeNumber(left) % denom;
        }
        case '==':
          return left == right;
        case '!=':
          return left != right;
        case '>':
          return toSafeNumber(left) > toSafeNumber(right);
        case '<':
          return toSafeNumber(left) < toSafeNumber(right);
        case '>=':
          return toSafeNumber(left) >= toSafeNumber(right);
        case '<=':
          return toSafeNumber(left) <= toSafeNumber(right);
        default:
          return null;
      }
    }
    case 'UnaryOp':
      if (node.op === '!') return !safeEvaluateAst(node.operand, context, budget);
      if (node.op === '-') return -toSafeNumber(safeEvaluateAst(node.operand, context, budget));
      return null;
    case 'Ternary':
      return safeEvaluateAst(node.cond, context, budget)
        ? safeEvaluateAst(node.then, context, budget)
        : safeEvaluateAst(node.else, context, budget);
    case 'Member': {
      const obj = safeEvaluateAst(node.obj, context, budget);
      return safeReadOwnProperty(obj, node.field);
    }
    case 'Index': {
      const obj = safeEvaluateAst(node.obj, context, budget);
      const idx = safeEvaluateAst(node.index, context, budget);
      if (obj == null || idx == null) return null;
      return safeReadOwnProperty(obj, String(idx));
    }
    case 'Assign': {
      if (isForbiddenKey(node.target)) {
        throw new GenUISecurityError('FORBIDDEN_PROPERTY', `Blocked unsafe state target "${node.target}"`);
      }
      return {
        __reactive: 'assign',
        target: normalizeStateKey(node.target),
        value: safeEvaluateAst(node.value, context, budget)
      };
    }
    case 'Comp': {
      if (FORBIDDEN_COMPONENT_NAMES.has(node.name)) {
        throw new GenUISecurityError('FORBIDDEN_COMPONENT', `Blocked disallowed component "${node.name}"`);
      }
      const lower = node.name.toLowerCase();
      if (ALLOWED_ACTION_CALLS.has(lower)) {
        return { __genuiActions: evalActionNode(node, context, budget) };
      }
      if (ALLOWED_PURE_FUNCTIONS.has(lower)) {
        if (lower === 'each') {
          return evalPureFunction(node.name, [], node.args, context, budget);
        }
        const evaluatedArgs = node.args.map(arg => safeEvaluateAst(arg, context, budget));
        return evalPureFunction(node.name, evaluatedArgs, node.args, context, budget);
      }
      if (node.mappedProps) {
        const props: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(node.mappedProps)) {
          if (isForbiddenKey(k)) {
            throw new GenUISecurityError('FORBIDDEN_PROPERTY', `Blocked unsafe prop "${k}"`);
          }
          props[k] = safeEvaluateAst(v, context, budget);
        }
        return {
          type: 'element',
          typeName: node.name,
          props,
          partial: false,
          ...(node.componentId ? { componentId: node.componentId } : {})
        };
      }
      throw new GenUISecurityError('FORBIDDEN_FUNCTION', `Blocked unknown call "${node.name}"`);
    }
  }
}

export function isAstLikeNode(value: unknown): value is ASTNode {
  return (
    typeof value === 'object'
    && value !== null
    && 'k' in value
    && typeof (value as { k?: unknown }).k === 'string'
  );
}
