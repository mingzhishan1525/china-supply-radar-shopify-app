export type ChatCompletionMessage = {
  role: "system" | "user";
  content: string;
};

export type AimarchClientConfig = {
  baseUrl?: string;
  apiKey?: string;
  primaryModel: string;
  fallbackModel?: string;
  timeoutMs: number;
};

export type AimarchCompletionRequest = {
  messages: ChatCompletionMessage[];
  maxTokens?: number;
  temperature?: number;
  model?: string;
};

export type AimarchCompletionResult = {
  content: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  latencyMs: number;
  requestId: string | null;
  finishReason?: string | null;
};

export class AimarchGatewayError extends Error {
  readonly code: string;
  readonly status: number;
  readonly isTimeout: boolean;

  constructor(code: string, message: string, status: number, isTimeout = false) {
    super(message);
    this.name = "AimarchGatewayError";
    this.code = code;
    this.status = status;
    this.isTimeout = isTimeout;
  }
}

type OpenAiChatResponse = {
  id?: string;
  model?: string;
  choices?: Array<{
    finish_reason?: string | null;
    message?: {
      content?: string | null;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
  error?: {
    message?: string;
    code?: string;
  };
};

// Conservative DeepSeek USD/1M token rates for internal unit-economics tracking.
const DEFAULT_INPUT_USD_PER_MILLION = 0.27;
const DEFAULT_OUTPUT_USD_PER_MILLION = 1.1;

export function isAimarchConfigured(config: AimarchClientConfig): boolean {
  return Boolean(config.baseUrl && config.apiKey);
}

export function estimateCostUsd(promptTokens: number, completionTokens: number): number {
  const inputCost = (Math.max(0, promptTokens) / 1_000_000) * DEFAULT_INPUT_USD_PER_MILLION;
  const outputCost = (Math.max(0, completionTokens) / 1_000_000) * DEFAULT_OUTPUT_USD_PER_MILLION;
  return Number((inputCost + outputCost).toFixed(6));
}

export async function callAimarchChatCompletion(
  config: AimarchClientConfig,
  request: AimarchCompletionRequest,
  fetchImpl: typeof fetch = fetch,
): Promise<AimarchCompletionResult> {
  if (!config.baseUrl || !config.apiKey) {
    throw new AimarchGatewayError(
      "ai_not_configured",
      "AI inventory advisor is not enabled on this server yet. Deterministic reorder alerts remain active.",
      503,
    );
  }

  const endpoint = buildCompletionsUrl(config.baseUrl);
  const targetModel = request.model || config.primaryModel;
  const startedAt = Date.now();

  let response: Response;
  try {
    // Zero automatic retries on timeout/network failure to avoid duplicate upstream charges.
    response = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.apiKey}`,
      },
      signal: AbortSignal.timeout(config.timeoutMs),
      body: JSON.stringify({
        model: targetModel,
        messages: request.messages,
        temperature: request.temperature ?? 0.2,
        max_tokens: Math.min(request.maxTokens ?? 1800, 2500),
        stream: false,
        response_format: { type: "json_object" },
      }),
    });
  } catch (error) {
    const isTimeout =
      error instanceof Error &&
      (error.name === "TimeoutError" || error.name === "AbortError");
    throw new AimarchGatewayError(
      isTimeout ? "ai_timeout" : "ai_network_error",
      isTimeout
        ? "AI analysis timed out. Your deterministic inventory numbers are still ready."
        : "AI service is temporarily unreachable. Your deterministic inventory numbers are still ready.",
      504,
      isTimeout,
    );
  }

  const latencyMs = Date.now() - startedAt;
  let payload: OpenAiChatResponse;
  try {
    payload = (await response.json()) as OpenAiChatResponse;
  } catch {
    throw new AimarchGatewayError(
      "ai_invalid_response",
      "AI service returned an unreadable response. Please retry shortly.",
      502,
    );
  }

  if (!response.ok) {
    throw new AimarchGatewayError(
      response.status === 429 ? "ai_rate_limited" : "ai_upstream_error",
      response.status === 429
        ? "AI capacity is momentarily busy. Please try again in a minute."
        : "AI analysis could not be completed right now. Deterministic reorder alerts remain available.",
      response.status === 429 ? 429 : 502,
    );
  }

  const content = payload.choices?.[0]?.message?.content?.trim();
  if (!content) {
    throw new AimarchGatewayError(
      "ai_empty_response",
      "AI service returned an empty analysis. Please retry.",
      502,
    );
  }

  const promptTokens = payload.usage?.prompt_tokens ?? 0;
  const completionTokens = payload.usage?.completion_tokens ?? 0;
  const totalTokens = payload.usage?.total_tokens ?? promptTokens + completionTokens;

  return {
    content,
    model: payload.model || targetModel,
    promptTokens,
    completionTokens,
    totalTokens,
    estimatedCostUsd: estimateCostUsd(promptTokens, completionTokens),
    latencyMs,
    requestId: payload.id ?? null,
    finishReason: payload.choices?.[0]?.finish_reason ?? null,
  };
}

function buildCompletionsUrl(baseUrl: string): string {
  const normalized = baseUrl.replace(/\/$/, "");
  if (normalized.endsWith("/chat/completions")) {
    return normalized;
  }
  if (normalized.endsWith("/v1")) {
    return `${normalized}/chat/completions`;
  }
  return `${normalized}/v1/chat/completions`;
}
