export function parseCatalog(_json: unknown): {
  models: Array<{
    modelID: string;
    name: string;
    family: string;
    limit: { context: number; output: number };
    cost: { input: number; output: number; cache: { read: number } };
  }>;
  families: string[];
} {
  throw new Error("not implemented: parseCatalog");
}
