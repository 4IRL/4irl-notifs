// Standalone so strings.ts can import the type without pulling in needsAttention's
// component imports (which the e2e/node tsconfig projects cannot compile).
export type AttentionKey = 'down' | 'stalled' | 'pending' | 'unprovisioned' | 'dead' | 'waitingUrl';
