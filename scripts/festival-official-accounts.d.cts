export declare const FESTIVAL_OFFICIAL_ACCOUNTS: Readonly<
  Record<string, { instagram?: string; x?: string }>
>;
export declare function officialAccounts(
  id: string,
): { instagram?: string; x?: string } | null;
