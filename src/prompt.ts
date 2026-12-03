export function toAcpPrompt(_input: {
  system: string[];
  messages: Array<{ role: string; parts: any[] }>;
  firstTurn: boolean;
}): unknown[] {
  throw new Error("not implemented: toAcpPrompt");
}
