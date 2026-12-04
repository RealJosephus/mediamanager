export type NotificationErrorHandler = (error: unknown) => void;
export type RunNotification = (operation: () => Promise<void>) => void | PromiseLike<void>;
export type ScheduleNotification = (callback: () => Promise<void>, delay: number) => NodeJS.Timeout | null | undefined;
export type CancelNotification = (timer: NodeJS.Timeout) => void;

export interface NotificationEventSource<Event extends string, Data> {
  on(event: Event, listener: (data: Data) => void): unknown;
  off(event: Event, listener: (data: Data) => void): unknown;
}

export interface NotificationItem {
  Id?: string | null;
  Type?: unknown;
  NativeType?: unknown;
  IsFolder?: boolean;
}

export function notificationItemType(item: Pick<NotificationItem, 'Type' | 'NativeType'> | null | undefined): string {
  return String(item?.Type ?? item?.NativeType ?? '').split('.').at(-1) ?? '';
}
