/**
 * Shared RSS feed item/channel shapes.
 *
 * Content loading itself happens in BrowserFeedContentService (fetch + parse
 * in the client, direct from the feed's origin).
 */
export interface FeedItem {
  title: string;
  description: string;
  link: string;
  pubDate?: string;
  author?: string;
  category?: string;
  contentEncoded?: string;
  imageUrl?: string;
  images?: string[];
  links?: string[];
}

export interface FeedChannelInfo {
  channelTitle?: string;
  channelDescription?: string;
  channelLogo?: string;
  items: FeedItem[];
}
