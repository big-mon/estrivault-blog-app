export type OgpMode = 'cache-only' | 'fetch' | 'disabled';

export type OgpMetadataSource = 'fetch' | 'manual' | 'fallback';

export type OgpMetadataStatus = 'ok' | 'fallback' | 'error';

export interface OgpMetadataStoreEntry {
  title?: string;
  description?: string;
  image?: string;
  url?: string;
  siteName?: string;
  type?: string;
  fetchedAt?: string;
  expiresAt?: string;
  lastAttemptAt?: string;
  lastError?: string;
  source?: OgpMetadataSource;
  status?: OgpMetadataStatus;
}

export interface OgpMetadataStore {
  version?: number;
  entries?: Record<string, OgpMetadataStoreEntry>;
}

export interface OgpOptions {
  mode?: OgpMode;
  metadataStore?: OgpMetadataStore;
}

export interface ImageDimensionsEntry {
  width: number;
  height: number;
}

/**
 * Delivered pixel sizes of Cloudinary body images, keyed by public ID.
 * Maintained by scripts/refresh-image-dimensions.mjs; used to emit
 * width/height attributes so browsers can reserve the aspect ratio (CLS).
 */
export interface ImageDimensionsStore {
  version?: number;
  entries?: Record<string, ImageDimensionsEntry>;
}

export interface ProcessorOptions {
  cloudinaryCloudName?: string;
  ogp?: OgpOptions;
  imageDimensions?: ImageDimensionsStore;
}

/** 投稿のメタ情報 */
export interface PostMeta {
  slug: string;
  title: string;
  description: string;
  publishedAt: Date;
  updatedAt?: Date;
  category: string;
  tags: string[];
  coverImage?: string;
  showArticleThumbnail?: boolean;
  draft?: boolean;
  readingTime?: number;
}

/** 見出し情報 */
export interface HeadingInfo {
  id: string;
  level: number;
  text: string;
}

/** 投稿のメタ・本文 */
export interface PostHTML {
  meta: PostMeta;
  html: string;
  headings: HeadingInfo[];
  originalPath?: string;
  hasCodeBlocks?: boolean;
}
