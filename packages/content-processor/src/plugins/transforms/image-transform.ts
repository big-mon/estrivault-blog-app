import { visit } from 'unist-util-visit';
import type { Plugin } from 'unified';
import type { Element, Root, Text } from 'hast';
import { buildUrl, buildSrcSet, type BuildUrlOptions } from '@estrivault/cloudinary-utils';

export interface ImageTransformOptions {
  /** Cloudinaryクラウド名（必須） */
  cloudinaryCloudName: string;
  /** 配信寸法ストア（public ID → width/height）。width/height 属性の付与に使う */
  imageDimensions?: import('../../types').ImageDimensionsStore;
}

/**
 * 本文画像のURLをCloudinary CDN URLへ解決する。
 *
 * ネットワークパス参照とscheme付きURIは入力をそのまま返し、それ以外は既存の
 * HTML変換と同じpublic IDおよび変換条件を使う。変換対象なのにクラウド名がない
 * 場合は、壊れた相対パスを公開しないよう明示的に失敗させる。
 */
export function resolveBodyImageUrl(
  src: string,
  cloudinaryCloudName: string | undefined,
  mode: 'fill' | 'fit' = 'fit',
): string {
  if (isExternalBodyImageUrl(src)) {
    return src;
  }

  const publicId = getBodyImagePublicId(src);
  if (!publicId) {
    return src;
  }

  const normalizedCloudinaryCloudName = cloudinaryCloudName?.trim();
  if (!normalizedCloudinaryCloudName) {
    throw new Error('cloudinaryCloudName is required for body image transformation');
  }

  return buildUrl(normalizedCloudinaryCloudName, publicId, {
    w: 1200,
    mode,
    quality: 'auto',
  });
}

function getBodyImagePublicId(src: string): string {
  const path = src.split(/[?#]/, 1)[0] ?? '';
  const normalizedPath = path.startsWith('/') ? path.slice(1) : path.replace(/^\.\//, '');

  if (normalizedPath.split('/').includes('..')) {
    throw new Error(
      `Body image source ${JSON.stringify(src)} cannot use parent-relative path segments`,
    );
  }

  const filenameStart = normalizedPath.lastIndexOf('/') + 1;
  const extensionStart = normalizedPath.lastIndexOf('.');
  const hasExtension = extensionStart > filenameStart && extensionStart < normalizedPath.length - 1;

  return hasExtension ? normalizedPath.slice(0, extensionStart) : normalizedPath;
}

const EXTERNAL_BODY_IMAGE_URL_PATTERN = /^(?:\/\/|[A-Za-z][A-Za-z0-9+.-]*:)/i;

function isExternalBodyImageUrl(src: string): boolean {
  return EXTERNAL_BODY_IMAGE_URL_PATTERN.test(src);
}

/**
 * 画像パスをCloudinary CDN URLに変換するrehypeプラグイン
 */
export const rehypeImageTransform: Plugin<[ImageTransformOptions?], Root, Root> = (options) => {
  const { cloudinaryCloudName, imageDimensions } = options || {};

  if (!cloudinaryCloudName?.trim()) {
    throw new Error('cloudinaryCloudName is required for rehypeImageTransform');
  }

  const normalizedCloudinaryCloudName = cloudinaryCloudName.trim();

  return (tree: Root) => {
    let imageOrdinal = 0;
    const paragraphFigures = new WeakMap<Element, Element>();
    const childFigures = new WeakMap<Element, Element>();

    visit(tree, 'element', (node, index, parent) => {
      if (node.tagName !== 'img' || !node.properties || !parent || index === undefined) {
        return undefined;
      }

      const src = node.properties.src;
      const title = node.properties.title;

      if (typeof src !== 'string' || !src) {
        return undefined;
      }

      const mode =
        (node.properties['data-mode'] as string) === 'fill' ? ('fill' as const) : ('fit' as const);
      const resolvedSrc = resolveBodyImageUrl(src, normalizedCloudinaryCloudName, mode);
      if (resolvedSrc === src) {
        return undefined;
      }

      const isFirstImage = imageOrdinal === 0;
      imageOrdinal += 1;

      const publicId = getBodyImagePublicId(src);
      const buildOptions: BuildUrlOptions = { w: 1200, mode, quality: 'auto' };

      // 配信寸法が分かっている画像には width/height を付け、読み込み前に
      // ブラウザがアスペクト比を確保できるようにする（CLS対策）。
      // 著者が明示した寸法がある場合はそちらを優先する。
      const dimensions = imageDimensions?.entries?.[publicId];
      if (dimensions && !node.properties.width && !node.properties.height) {
        node.properties.width = dimensions.width;
        node.properties.height = dimensions.height;
      }

      node.properties.src = resolvedSrc;
      node.properties.srcset = buildSrcSet(normalizedCloudinaryCloudName, publicId, buildOptions);
      node.properties.decoding = 'async';
      if (isFirstImage) {
        delete node.properties.loading;
      } else {
        node.properties.loading = 'lazy';
      }

      if (!node.properties.sizes) {
        node.properties.sizes = '(max-width: 640px) 100vw, (max-width: 768px) 90vw, 800px';
      }

      const figureChildren = [node];
      if (title && typeof title === 'string') {
        const figcaption = {
          type: 'element' as const,
          tagName: 'figcaption',
          properties: {},
          children: [{ type: 'text' as const, value: title }],
        };
        figureChildren.push(figcaption);
      }

      const figure: Element = {
        type: 'element',
        tagName: 'figure',
        properties: {},
        children: figureChildren,
      };

      if (isImageOnlyParagraph(parent, node)) {
        paragraphFigures.set(parent, figure);
      } else if (!isParagraph(parent)) {
        childFigures.set(node, figure);
      } else {
        return undefined;
      }

      if (typeof title === 'string') {
        delete node.properties.title;
      }
      return undefined;
    });

    visit(tree, 'element', (node, index, parent) => {
      if (!parent || index === undefined || !Array.isArray(parent.children)) {
        return undefined;
      }

      const paragraphFigure = paragraphFigures.get(node);
      if (paragraphFigure) {
        parent.children[index] = paragraphFigure;
        paragraphFigures.delete(node);
        return undefined;
      }

      const childFigure = childFigures.get(node);
      if (childFigure) {
        parent.children[index] = childFigure;
        childFigures.delete(node);
      }
      return undefined;
    });

    return tree;
  };
};

function isParagraph(node: { type: string }): node is Element {
  return node.type === 'element' && (node as Element).tagName === 'p';
}

function isImageOnlyParagraph(parent: { type: string }, image: Element): parent is Element {
  if (!isParagraph(parent)) {
    return false;
  }

  return parent.children.every((child) => {
    if (child === image) {
      return true;
    }
    return child.type === 'text' && (child as Text).value.trim() === '';
  });
}
