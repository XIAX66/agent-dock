import type { SessionContextMenuScope } from './types';

export interface RichTableHandle {
  getRawMarkdown(): string | undefined;
  isShowingSource(): boolean;
  toggleSource(): void;
  openFullscreen?: () => void;
}

export interface MessageContextMeta {
  role: 'assistant' | 'user';
  rawMarkdown: string;
  turnId?: string;
  sectionId?: string;
  exportable?: boolean;
}

export interface DiagramHandle {
  kind: 'mermaid' | 'svg';
  getSvgMarkup(): string | null;
  getSourceCode(): string;
  openLightbox(): void;
  toggleSource(): void;
  isShowingSource(): boolean;
}

const sessionScopes = new WeakMap<Element, SessionContextMenuScope>();
const richTableHandles = new WeakMap<Element, RichTableHandle>();
const messageMetas = new WeakMap<Element, MessageContextMeta>();
const diagramHandles = new WeakMap<Element, DiagramHandle>();
const imageLightboxTriggers = new WeakMap<Element, () => void>();
const filePasteHandlers = new WeakMap<Element, (files: File[]) => void>();

export function registerSessionContextMenuScope(el: Element, scope: SessionContextMenuScope): () => void {
  sessionScopes.set(el, scope);
  return () => {
    if (sessionScopes.get(el) === scope) sessionScopes.delete(el);
  };
}

export function findSessionContextMenuScope(target: Element | null): SessionContextMenuScope | undefined {
  let cursor: Element | null = target;
  while (cursor) {
    const found = sessionScopes.get(cursor);
    if (found) return found;
    cursor = cursor.parentElement;
  }
  return undefined;
}

export function registerRichTableHandle(el: Element, handle: RichTableHandle): () => void {
  richTableHandles.set(el, handle);
  return () => {
    if (richTableHandles.get(el) === handle) richTableHandles.delete(el);
  };
}

export function findRichTableHandle(target: Element | null): RichTableHandle | undefined {
  let cursor: Element | null = target;
  while (cursor) {
    const found = richTableHandles.get(cursor);
    if (found) return found;
    cursor = cursor.parentElement;
  }
  return undefined;
}

export function registerMessageContextMeta(el: Element, meta: MessageContextMeta): () => void {
  messageMetas.set(el, meta);
  return () => {
    if (messageMetas.get(el) === meta) messageMetas.delete(el);
  };
}

export function findMessageContextMeta(target: Element | null): { element: Element; meta: MessageContextMeta } | undefined {
  let cursor: Element | null = target;
  while (cursor) {
    const found = messageMetas.get(cursor);
    if (found) return { element: cursor, meta: found };
    cursor = cursor.parentElement;
  }
  return undefined;
}

export function registerDiagramHandle(el: Element, handle: DiagramHandle): () => void {
  diagramHandles.set(el, handle);
  return () => {
    if (diagramHandles.get(el) === handle) diagramHandles.delete(el);
  };
}

export function findDiagramHandle(target: Element | null): { element: Element; handle: DiagramHandle } | undefined {
  let cursor: Element | null = target;
  while (cursor) {
    const found = diagramHandles.get(cursor);
    if (found) return { element: cursor, handle: found };
    cursor = cursor.parentElement;
  }
  return undefined;
}

export function registerImageLightboxTrigger(el: Element, trigger: () => void): () => void {
  imageLightboxTriggers.set(el, trigger);
  return () => {
    if (imageLightboxTriggers.get(el) === trigger) imageLightboxTriggers.delete(el);
  };
}

export function findImageLightboxTrigger(target: Element | null): (() => void) | undefined {
  let cursor: Element | null = target;
  while (cursor) {
    const found = imageLightboxTriggers.get(cursor);
    if (found) return found;
    cursor = cursor.parentElement;
  }
  return undefined;
}

export function registerFilePasteHandler(el: Element, handler: (files: File[]) => void): () => void {
  filePasteHandlers.set(el, handler);
  return () => {
    if (filePasteHandlers.get(el) === handler) filePasteHandlers.delete(el);
  };
}

export function findFilePasteHandler(target: Element | null): ((files: File[]) => void) | undefined {
  let cursor: Element | null = target;
  while (cursor) {
    const found = filePasteHandlers.get(cursor);
    if (found) return found;
    cursor = cursor.parentElement;
  }
  return undefined;
}
