import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3GenerateResult,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider";
import type { SessionPool } from "./acp/pool.js";
import type { DevinSettings, ModelInfo } from "./types.js";

export class DevinLanguageModel implements LanguageModelV3 {
  readonly specificationVersion = "v3" as const;
  readonly provider = "devin";
  readonly modelId: string;
  readonly supportedUrls = {};

  constructor(deps: {
    pool: SessionPool;
    modelInfo: ModelInfo;
    settings: DevinSettings;
    resolveAgent(headers: Record<string, string>): { agent?: string };
    log(msg: string): void;
  }) {
    this.modelId = deps.modelInfo.modelID;
  }

  async doGenerate(_options: LanguageModelV3CallOptions): Promise<LanguageModelV3GenerateResult> {
    throw new Error("not implemented: DevinLanguageModel.doGenerate");
  }

  async doStream(_options: LanguageModelV3CallOptions): Promise<{ stream: ReadableStream<LanguageModelV3StreamPart> }> {
    throw new Error("not implemented: DevinLanguageModel.doStream");
  }
}
