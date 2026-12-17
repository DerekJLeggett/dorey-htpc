// PodcastSubscription interface for backend API
export interface PodcastSubscription {
  id?: number; // optional, for unsubscribe
  podcastId: number; // required for backend
  feedUrl: string;
  title: string;
  logoUrl?: string;
  subscribedAt?: string;
  // Add other fields as needed (e.g., userId, imageUrl, etc.)
}
