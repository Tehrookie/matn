export function collectListPages<T>(path: string, key: string,
  load: (path: string) => Promise<Record<string, unknown>>): Promise<T[]>;
export function fetchListPages<T>(path: string, key: string): Promise<T[]>;
