import { init } from './0001-init.ts';
export interface Migration {
  up: string;
}
export const migrations: Migration[] = [init];
