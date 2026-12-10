export declare const PG_IMAGE: string;
export declare function projectName(env: string): string;
export declare function containerName(env: string): string;
export declare function resolveSelectionOrThrow(files: string[], selector: string): string[];
export declare function containerExists(env: string): boolean;
export declare function startPostgres(env: string): void;
export declare function psql(env: string, sql: string): string;
export declare function stopPostgres(env: string): void;
