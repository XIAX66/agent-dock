export const ANNOTATION_COLORS = ['yellow', 'green', 'blue', 'pink', 'purple'] as const;
export type AnnotationColor = (typeof ANNOTATION_COLORS)[number];

export const ANNOTATION_KINDS = ['highlight', 'underline', 'note'] as const;
export type AnnotationKind = (typeof ANNOTATION_KINDS)[number];

export interface NormalizedRect {
  /** 0..1 relative to page width */
  x: number;
  /** 0..1 relative to page height */
  y: number;
  /** 0..1 relative to page width */
  w: number;
  /** 0..1 relative to page height */
  h: number;
}

export interface PaperAnnotation {
  id: string;
  kind: AnnotationKind;
  color: AnnotationColor;
  /** 1-based page number */
  page: number;
  quote: string;
  comment: string;
  tags: string[];
  rects: NormalizedRect[];
  textOffset?: {
    start: number;
    end: number;
  };
  /** 创建该标注的会话；会话分享令牌只能看到/修改本会话作用域内的标注。旧数据缺省视为主人全局标注。 */
  sessionId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PaperReadingState {
  lastPage: number;
  zoom?: number;
  darkMode?: boolean;
  updatedAt: string;
}

export interface PaperDocumentRecord {
  paperId: string;
  title: string;
  fileName: string;
  size: number;
  pageCount?: number;
  lastPath: string;
  /** 最近一次打开该文献的会话（仅作展示/排序参考，不再作为鉴权依据）。 */
  lastSessionId?: string;
  /** 曾在其中打开过该文献的全部会话（会话分享令牌的鉴权依据）。 */
  sessionIds?: string[];
  pinnedPath?: string;
  readingState: PaperReadingState;
  annotations: PaperAnnotation[];
  createdAt: string;
  updatedAt: string;
}

export interface PaperCandidateItem {
  source: 'upload' | 'workspace' | 'library';
  path: string;
  name: string;
  title: string;
  size: number;
  mtime: string;
  paperId?: string;
  annotationCount: number;
  lastPage?: number;
  pageCount?: number;
}

export interface CreateAnnotationInput {
  kind?: AnnotationKind;
  color?: AnnotationColor;
  page: number;
  quote?: string;
  comment?: string;
  tags?: string[];
  rects?: NormalizedRect[];
  textOffset?: { start: number; end: number };
}

export interface UpdateAnnotationInput {
  kind?: AnnotationKind;
  color?: AnnotationColor;
  comment?: string;
  tags?: string[];
  rects?: NormalizedRect[];
}

export interface UpdateReadingStateInput {
  lastPage?: number;
  zoom?: number;
  darkMode?: boolean;
  pageCount?: number;
  title?: string;
}
