declare module '*reusable-kit/src/utils.mjs' {
  export function esc(s: unknown): string;
  export function stamp(d?: Date): string;
  export function nowStr(d?: Date): string;
  export function dateStr(d?: Date): string;
  export function sleep(ms: number): Promise<void>;
  export function safeDataName(prefix?: string, suffix?: string): string;
}
