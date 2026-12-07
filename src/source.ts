export interface SourceMetadata {
  originalUrl: string;
  resolvedUrl: string;
  platform: string;
  postId: string;
  title: string;
  author: string;
  authorUrl: string;
  publishedAt: string;
  published_date: string;
  content: string;
  images: string[];
  videos: string[];
  method: string;
  cover?: string;
  extractionMethod?: string;
  fieldSources?: Record<string, string>;
  warnings?: string[];
  missingFields?: string[];
  message?: string;
}
