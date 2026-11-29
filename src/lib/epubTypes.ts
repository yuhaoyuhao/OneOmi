/** Wire responses returned by the Rust EPUB commands. */

export type EpubChapter = {
  id: string;
  title: string;
  href: string;
};

export type EpubTocNode = {
  title: string;
  href: string;
  children: EpubTocNode[];
};

/** `coverHref`, `fixedLayout`, and `warnings` remain optional for older packages and backends. */
export type EpubOpenResponse = {
  title: string;
  author: string;
  chapters: EpubChapter[];
  toc: EpubTocNode[];
  coverHref?: string;
  fixedLayout?: boolean;
  warnings?: string[];
};

/** Chapter warnings were added after the original chapter response. */
export type EpubChapterResponse = {
  html: string;
  href: string;
  skipped: number;
  warnings?: string[];
};

export type EpubSearchHit = {
  chapter: number;
  href: string;
  title: string;
  excerpt: string;
  /** Zero-based occurrence within the chapter. Older backends omitted it. */
  occurrence?: number;
};

export type EpubSearchResponse = {
  hits: EpubSearchHit[];
  truncated: boolean;
};
