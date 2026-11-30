const stripSlash = (base: string) => base.replace(/\/+$/, "");

export const sessionUrl = (base: string, sessionId: string): string => `${stripSlash(base)}/sessions/${sessionId}`;

export const messageUrl = (base: string, sessionId: string, seq: number): string => `${sessionUrl(base, sessionId)}?m=${seq}`;
