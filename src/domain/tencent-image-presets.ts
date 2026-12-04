export interface TencentImageModelPreset {
  id: string;
  displayName: string;
  modelName: string;
  modelVersion: string;
  resolutions: string[];
  aspectRatios: string[];
  maxReferenceImages: number | null;
  quantity: {
    path: string;
    default: number;
    max: number;
    reserveStrategy: "requested" | "max";
  };
}

const commonRatios = ["1:1", "2:3", "3:2", "3:4", "4:3", "16:9", "9:16", "21:9"];
const ggRatios = ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"];
const gg31Ratios = ["1:1", "1:4", "1:8", "2:3", "3:2", "3:4", "4:1", "4:3", "4:5", "5:4", "8:1", "9:16", "16:9", "21:9"];

function preset(
  modelName: string,
  modelVersion: string,
  options: {
    resolutions?: string[];
    aspectRatios?: string[];
    maxReferenceImages?: number | null;
    outputImageCountMax?: number;
  } = {}
): TencentImageModelPreset {
  const outputImageCountMax = options.outputImageCountMax;
  return {
    id: `${modelName.toLowerCase()}-${modelVersion.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
    displayName: `${modelName} ${modelVersion}`,
    modelName,
    modelVersion,
    resolutions: options.resolutions ?? [],
    aspectRatios: options.aspectRatios ?? [],
    maxReferenceImages: options.maxReferenceImages ?? null,
    quantity: {
      path: "$.OutputConfig.OutputImageCount",
      default: 1,
      max: outputImageCountMax ?? 1,
      reserveStrategy: outputImageCountMax ? "requested" : "max"
    }
  };
}

export const TENCENT_IMAGE_MODEL_PRESETS: TencentImageModelPreset[] = [
  preset("OG", "image2_low", { resolutions: ["1K", "2K", "4K"], aspectRatios: commonRatios, outputImageCountMax: 8 }),
  preset("OG", "image2_medium", { resolutions: ["1K", "2K", "4K"], aspectRatios: commonRatios, outputImageCountMax: 8 }),
  preset("OG", "image2_high", { resolutions: ["1K", "2K", "4K"], aspectRatios: commonRatios, outputImageCountMax: 8 }),
  preset("GG", "2.5", { resolutions: ["1K", "2K", "4K"], aspectRatios: ggRatios, maxReferenceImages: 3 }),
  preset("GG", "3.0", { resolutions: ["1K", "2K", "4K"], aspectRatios: ggRatios, maxReferenceImages: 14 }),
  preset("GG", "3.1", { resolutions: ["720P", "1K", "2K", "4K"], aspectRatios: gg31Ratios, maxReferenceImages: 14 }),
  preset("SI", "4.0", { resolutions: ["1K", "2K", "4K"], maxReferenceImages: 14 }),
  preset("SI", "4.5", { resolutions: ["2K", "4K"], maxReferenceImages: 14 }),
  preset("SI", "5.0-lite", { resolutions: ["2K", "3K"], maxReferenceImages: 14 }),
  preset("Qwen", "0925", { maxReferenceImages: 1 }),
  preset("Hunyuan", "3.0", { maxReferenceImages: 3 }),
  preset("Vidu", "q2", { resolutions: ["1080p", "2K", "4K"], aspectRatios: commonRatios, maxReferenceImages: 7 }),
  preset("Kling", "2.1", { resolutions: ["1k", "2k"], aspectRatios: commonRatios, maxReferenceImages: 4, outputImageCountMax: 9 }),
  preset("Kling", "3.0", { resolutions: ["1k", "2k"], aspectRatios: commonRatios, maxReferenceImages: 1, outputImageCountMax: 9 }),
  preset("Kling", "3.0-Omni", { resolutions: ["1k", "2k", "4k"], aspectRatios: [...commonRatios, "auto"], maxReferenceImages: 10, outputImageCountMax: 9 }),
  preset("Kling", "O1", { resolutions: ["1k", "2k", "4k"], aspectRatios: [...commonRatios, "auto"], maxReferenceImages: 10, outputImageCountMax: 9 }),
  preset("Kling", "scene", { outputImageCountMax: 9 })
];

export function findTencentImageModelPreset(modelName: unknown, modelVersion: unknown): TencentImageModelPreset | null {
  if (typeof modelName !== "string" || typeof modelVersion !== "string") return null;
  return (
    TENCENT_IMAGE_MODEL_PRESETS.find(
      (item) => item.modelName === modelName.trim() && item.modelVersion === modelVersion.trim()
    ) ?? null
  );
}

export function tencentImageParameterSchema(preset: TencentImageModelPreset): Record<string, unknown> {
  return {
    modelName: preset.modelName,
    modelVersion: preset.modelVersion,
    resolutions: preset.resolutions,
    aspectRatios: preset.aspectRatios,
    maxReferenceImages: preset.maxReferenceImages,
    supportsOutputImageCount: preset.quantity.reserveStrategy === "requested",
    maxOutputImages: preset.quantity.max
  };
}
