import { MAP_ANALYSIS_PROMPT } from "../data/mapAnalysisPrompt";

export interface GroqResponse {
  text: string;
}

/**
 * Task-specific configuration for optimal AI responses
 */
interface TaskConfig {
  temperature: number;
  maxTokens: number;
}

/**
 * Centralized Groq API service (drop-in replacement for GeminiApiService):
 * - Uses Groq's free, OpenAI-compatible chat completions endpoint
 * - Automatic fallback models if the primary is rate-limited (429) or unavailable (404)
 * - Task-specific temperature and token settings
 * - Domain knowledge for groundwater analysis
 * - Consistent error normalization
 */
export class GroqApiService {
  private apiKeys: string[] = [];
  private currentKeyIndex: number = 0;
  private disabledKeys: Set<string> = new Set();

  private primaryModel =
    (import.meta.env.VITE_GROQ_MODEL as string) || "openai/gpt-oss-120b";

  // Fallback order (current free-tier Groq models; llama-3.x and llama-4-scout
  // were shut down for free/developer tiers on 2026-07-17 / 2026-08-16)
  private fallbackModels = [
    "qwen/qwen3.8-27b",
    "openai/gpt-oss-20b",
  ];

  // Vision-capable model for image analysis (qwen3.8-27b is multimodal)
  private visionModel =
    (import.meta.env.VITE_GROQ_VISION_MODEL as string) ||
    "qwen/qwen3.8-27b";

  private triedModels = new Set<string>();

  private readonly apiUrl = "https://api.groq.com/openai/v1/chat/completions";

  private taskConfigs: Record<string, TaskConfig> = {
    general: { temperature: 0.4, maxTokens: 4096 },
    analysis: { temperature: 0.3, maxTokens: 6000 },
    visualization: { temperature: 0.5, maxTokens: 4096 },
    sql: { temperature: 0.1, maxTokens: 2048 },
    explanation: { temperature: 0.4, maxTokens: 4096 },
  };

  constructor(apiKeys: string | string[]) {
    this.apiKeys = Array.isArray(apiKeys) ? apiKeys.filter(Boolean) : [apiKeys].filter(Boolean);
    if (this.apiKeys.length === 0) {
      console.error("[GROQ] No valid API keys provided");
    }
  }

  private get apiKey(): string {
    return this.apiKeys[this.currentKeyIndex] || "";
  }

  /** Switches to the next available API key if the current one is exhausted */
  private rotateKey(): boolean {
    if (this.apiKeys.length <= 1) return false;

    const failedKey = this.apiKey;
    this.disabledKeys.add(failedKey);

    for (let i = 1; i < this.apiKeys.length; i++) {
      const nextIndex = (this.currentKeyIndex + i) % this.apiKeys.length;
      if (!this.disabledKeys.has(this.apiKeys[nextIndex])) {
        this.currentKeyIndex = nextIndex;
        console.warn(`[GROQ] Switched to backup API key (Index: ${this.currentKeyIndex})`);
        return true;
      }
    }
    return false;
  }

  // Domain knowledge for groundwater analysis - THE SOURCE of TRUTH for RULES
  private readonly DOMAIN_KNOWLEDGE = `
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
CGWB OFFICIAL DATA PROTOCOLS - MANDATORY COMPLIANCE
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

⚠️ DATA LOCK:
1. If data is provided in the query under "VERIFIED GROUND TRUTH DATA", you MUST use those exact numbers.
2. NEVER hallucinate or invent numbers if they are not provided.
3. TARGETED LOCATIONS: If the user explicitly asks for groundwater data for a specific location and no data is provided, state: "The specific data for [Location Name] is not available in my current dataset. Please check the INGRES portal."
4. GENERAL/OTHER QUERIES: If the user asks general questions (e.g., "Who is Virat Kohli", "Write a code") unrelated to groundwater:
   - You MAY answer them helpfully.
   - You MUST briefly mention: "I am primarily a Groundwater Analysis Assistant, but..."

⚠️ MATHEMATICAL CONVERSION RULES (NON-NEGOTIABLE):
1. Unit conversion: BCM = ham ÷ 100,000
   - Example trace: "2,000,000 ham ÷ 100,000 = 20.00 BCM"
2. Stage of Extraction Formula: (Extraction in ham / Extractable Resources in ham) × 100
   - Example trace: "(1,500,000 ham / 1,000,000 ham) × 100 = 150%"
3. ALWAYS show the raw ham value, the formula, and the final result.

CLASSIFICATION THRESHOLDS (CGWB Official):
- Stage > 100%: Over-Exploited (RED ALERT)
- Stage 90-100%: Critical (HIGH RISK)
- Stage 70-90%: Semi-Critical (MODERATE RISK)
- Stage < 70%: Safe (LOW RISK)

FORBIDDEN:
- "approximately", "around", "about", "roughly"
- Estimates not based on the provided ham values
- Omitting the BCM unit or the ham -> BCM calculation trace
`;

  // Data extraction schema for visualization - client builds charts from structured data
  private readonly DATA_EXTRACTION_SCHEMA = `
DATA EXTRACTION FOR VISUALIZATION:
When asked to compare locations, show trends, or visualize data, you MUST return structured data in a JSON code block.

The JSON should be wrapped in \`\`\`json and \`\`\` tags.

FOR COMPARISON QUERIES (e.g., "Compare Punjab and Haryana"):
\`\`\`json
{
  "dataType": "comparison",
  "locations": ["Punjab", "Haryana"],
  "metrics": {
    "extraction": [17096.20, 12500.50],
    "recharge": [11621.68, 14200.30],
    "stage": [147.1, 88.0]
  },
  "unit": "MCM"
}
\`\`\`

FOR TREND QUERIES (e.g., "Show trend for Delhi"):
\`\`\`json
{
  "dataType": "trend",
  "location": "Delhi",
  "years": ["2020-21", "2021-22", "2022-23", "2023-24", "2024-25"],
  "values": {
    "extraction": [150.2, 155.8, 158.2, 160.5, 162.1],
    "recharge": [125.3, 120.5, 119.8, 118.2, 117.5]
  },
  "unit": "MCM"
}
\`\`\`

FOR SECTOR USAGE QUERIES (e.g., "Sector-wise usage in Gujarat"):
\`\`\`json
{
  "dataType": "sector",
  "location": "Gujarat",
  "sectors": [
    { "name": "Agriculture", "percentage": 89.8 },
    { "name": "Domestic", "percentage": 7.2 },
    { "name": "Industrial", "percentage": 3.0 }
  ]
}
\`\`\`

FOR TOP RANKING QUERIES (e.g., "Top 5 over-exploited states"):
\`\`\`json
{
  "dataType": "ranking",
  "category": "Over-Exploited",
  "items": [
    { "name": "Punjab", "stage": 166.0 },
    { "name": "Rajasthan", "stage": 140.0 },
    { "name": "Haryana", "stage": 137.0 }
  ]
}
\`\`\`

IMPORTANT:
1. Use REAL data from your knowledge about Indian groundwater (CGWB data)
2. Include a brief text explanation BEFORE the JSON block
3. Return ONLY the JSON for the data, the chart will be built automatically
`;

  // Conversation history for context retention
  private conversationHistory: Array<{ role: string; content: string }> = [];
  private readonly MAX_HISTORY_LENGTH = 5;

  public addToHistory(role: "user" | "assistant", content: string) {
    this.conversationHistory.push({ role, content });
    if (this.conversationHistory.length > this.MAX_HISTORY_LENGTH * 2) {
      this.conversationHistory = this.conversationHistory.slice(-this.MAX_HISTORY_LENGTH * 2);
    }
  }

  public clearHistory() {
    this.conversationHistory = [];
  }

  private buildContextFromHistory(): string {
    if (this.conversationHistory.length === 0) return "";

    const historyStr = this.conversationHistory
      .map(
        (msg) =>
          `${msg.role.toUpperCase()}: ${msg.content.substring(0, 500)}${
            msg.content.length > 500 ? "..." : ""
          }`
      )
      .join("\n");

    return `\n\nCONVERSATION HISTORY (for context):\n${historyStr}\n`;
  }

  private buildSystemPrompt(
    task: "general" | "analysis" | "explanation" | "visualization" = "general"
  ) {
    const historyContext = this.buildContextFromHistory();

    const basePrompt = `You are INGRES AI Assistant, an expert AI for analyzing India's groundwater data from the CGWB (Central Ground Water Board) INGRES portal.

${this.DOMAIN_KNOWLEDGE}
${historyContext}

Key capabilities:
- Analyze 6,746 groundwater assessment blocks across India
- Categories: safe, semi_critical, critical, over_exploited, salinity
- Provide data-driven insights with specific numbers
- Understand both English and Hindi queries
- Support multi-turn conversations with context retention

Response guidelines:
- Be concise but comprehensive
- Always cite specific data when available
- Provide actionable recommendations
- Use bullet points for clarity
- For ambiguous queries, ask clarifying questions
- Reference conversation history when relevant`;

    if (task === "analysis") {
      return (
        basePrompt +
        `\n\nProvide a detailed technical analysis with:\n1. Key metrics and their implications\n2. Comparison with thresholds\n3. Risk assessment\n4. Specific recommendations`
      );
    } else if (task === "explanation") {
      return (
        basePrompt +
        `\n\nExplain in a clear, educational manner suitable for spoken delivery. Use simple language and natural speech patterns.`
      );
    } else if (task === "visualization") {
      return (
        basePrompt +
        `\n\n${this.DATA_EXTRACTION_SCHEMA}\n\nIMPORTANT: You MUST include a JSON data block in your response for this visualization request.`
      );
    }

    return basePrompt;
  }

  private async postChatCompletion(
    model: string,
    userPrompt: string,
    task: "general" | "analysis" | "explanation" | "visualization" | "sql" = "general",
    maxTokensOverride?: number
  ) {
    const config = this.taskConfigs[task] || this.taskConfigs.general;

    console.log(`[GROQ] Generating using model: ${model}`);

    const response = await fetch(this.apiUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: this.buildSystemPrompt(task === "sql" ? "general" : task) },
          { role: "user", content: userPrompt },
        ],
        temperature: config.temperature,
        max_tokens: maxTokensOverride ?? config.maxTokens,
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      let errorData: { error?: { message?: string; code?: string } } = {};
      try {
        errorData = JSON.parse(errorText);
      } catch {
        // failed to parse, leave errorData empty
      }

      const message = errorData?.error?.message || errorText || "Unknown error";
      const code = response.status;

      if (code === 429) {
        console.warn(`⚠️ Groq Rate Limit Exceeded for ${model}.`);
      } else {
        console.warn(`⚠️ Groq API Error (${model}): ${message}`);
      }

      throw Object.assign(new Error(`Groq API error (${model}): ${code} - ${message}`), {
        code,
      });
    }

    return response.json();
  }

  private isModelNotFound(err: unknown) {
    if (!err) return false;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const code = (err as any).code;
    const msg = String((err as any).message || "");
    return code === 404 || /not found|does not exist|decommissioned/i.test(msg);
  }

  async generateResponse(
    prompt: string,
    task: "general" | "analysis" | "explanation" | "visualization" = "general"
  ): Promise<GroqResponse> {
    if (!this.apiKey) throw new Error("Groq API key is required");

    this.triedModels.clear();
    this.addToHistory("user", prompt);

    let retryWithNewKey = true;
    let lastError: Error | unknown;

    while (retryWithNewKey) {
      retryWithNewKey = false;
      const modelsToTry = [this.primaryModel, ...this.fallbackModels].filter(
        (m) => !this.triedModels.has(m)
      );

      for (const model of modelsToTry) {
        try {
          this.triedModels.add(model);
          const data = await this.postChatCompletion(model, prompt, task);
          const text = data?.choices?.[0]?.message?.content || "No response text returned.";

          this.addToHistory("assistant", text);
          return { text };
        } catch (err: unknown) {
          lastError = err;

          const isNotFound = this.isModelNotFound(err);
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const isRateLimited = (err as any).code === 429;

          if (isNotFound) {
            console.warn(`[GROQ] Model ${model} not found. Trying next fallback...`);
            continue;
          }

          if (isRateLimited) {
            console.warn(`[GROQ] Model ${model} rate limited with current key.`);
            if (this.rotateKey()) {
              console.log("[GROQ] Rotating API key and retrying turn...");
              this.triedModels.clear();
              retryWithNewKey = true;
              break;
            }
            continue; // No more keys, try next model with same key
          }

          break; // Other fatal errors
        }
      }

      if (!retryWithNewKey) {
        console.error("Groq API final error:", lastError);
        throw lastError;
      }
    }

    throw new Error("Maximum retries with key rotation exceeded");
  }

  /** Analyze image using a Groq vision-capable model (predefined groundwater analysis prompt) */
  async analyzeImage(imageData: string, useMapAnalysisPrompt: boolean = true): Promise<string> {
    if (!this.apiKey) throw new Error("Groq API key is required");

    const analysisPrompt = useMapAnalysisPrompt
      ? MAP_ANALYSIS_PROMPT +
        "\n\nPlease analyze this INGRES groundwater map image and provide the comprehensive analysis in the specified JSON format."
      : "Analyze this groundwater map image and provide insights about the water levels, extraction rates, and regional conditions.";

    try {
      const response = await fetch(this.apiUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.visionModel,
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: analysisPrompt },
                { type: "image_url", image_url: { url: imageData } },
              ],
            },
          ],
          temperature: 0.3,
          max_tokens: 4096,
        }),
      });

      if (!response.ok) {
        const errorText = await response.text().catch(() => "Unknown error");
        throw new Error(`HTTP ${response.status}: ${errorText}`);
      }

      const data = await response.json();
      return data?.choices?.[0]?.message?.content || "No response text returned from image analysis.";
    } catch (err) {
      console.error("Groq Image API error:", err);
      throw err;
    }
  }

  /**
   * Classify user query intent using the LLM for semantic understanding.
   * Returns one of: SUMMARY | TREND | COMPARE | TOP_RANKING | SECTOR_USAGE | RISK_PROFILE | QUESTION | GREETING
   */
  async classifyIntent(query: string): Promise<string> {
    const classificationPrompt = `You are an intent classifier for a groundwater data assistant.
Classify this query into EXACTLY ONE of these intents:

INTENTS:
- SUMMARY: General status or overview of a location (e.g., "What's the status of Punjab?")
- TREND: Analysis over time, historical data (e.g., "Show trend for Delhi", "How has extraction changed?")
- COMPARE: Comparison between 2+ locations (e.g., "Compare Punjab and Haryana", "Punjab vs Rajasthan")
- TOP_RANKING: Top/bottom N, worst/best, rankings (e.g., "Top 10 over-exploited blocks", "Which states are worst?")
- SECTOR_USAGE: Sector breakdown, usage by sector (e.g., "Sector-wise usage in Gujarat", "How much does agriculture use?")
- RISK_PROFILE: Risk assessment, sustainability, vulnerability (e.g., "What's the risk in Delhi?", "Is Rajasthan sustainable?")
- QUESTION: Definition or explanation (e.g., "What is stage of extraction?", "Define ham")
- GREETING: Hello, hi, welcome messages

Query: "${query}"

Respond with ONLY the intent word (e.g., "COMPARE"). No explanation.`;

    try {
      const response = await fetch(this.apiUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.primaryModel,
          messages: [{ role: "user", content: classificationPrompt }],
          max_tokens: 10,
          temperature: 0,
        }),
      });

      if (!response.ok) {
        console.warn("[GROQ] Intent classification failed, defaulting to SUMMARY");
        return "SUMMARY";
      }

      const data = await response.json();
      const intent = data?.choices?.[0]?.message?.content?.trim().toUpperCase() || "SUMMARY";

      const validIntents = [
        "SUMMARY",
        "TREND",
        "COMPARE",
        "TOP_RANKING",
        "SECTOR_USAGE",
        "RISK_PROFILE",
        "QUESTION",
        "GREETING",
      ];
      if (validIntents.includes(intent)) {
        console.log(`[GROQ] Intent classified: ${intent}`);
        return intent;
      }

      console.warn(`[GROQ] Unknown intent "${intent}", defaulting to SUMMARY`);
      return "SUMMARY";
    } catch (err) {
      console.error("[GROQ] Intent classification error:", err);
      return "SUMMARY";
    }
  }
}
