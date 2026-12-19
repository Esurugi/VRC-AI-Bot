import type { ChatEvent } from './chat-search.js';

export interface PublicObservations {
  remember(event: ChatEvent): void;
  hasRecent(guild: string, channel: string, since: number, before: number): boolean;
  matches(event: ChatEvent): boolean;
  recentChannels(guild: string): readonly string[];
  invalidate(guild: string, channel: string): void;
  forget(guild: string, message: string): void;
}
