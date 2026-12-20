import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import { EMPTY_FLAGS, parseFieldReportRules, type ParsedIntake } from '@alaav/core';
import { z } from 'zod';
import { log, metric } from '../logger.js';

const bedrockOutput = z.object({
  category: z.enum(['men', 'women', 'family']),
  groupSize: z.number().int().min(1).max(12),
  approxAge: z.number().int().min(0).max(110).nullable().optional(),
  landmark: z.string().max(120).default(''),
  flags: z
    .object({
      elderly: z.boolean(),
      child: z.boolean(),
      medical: z.boolean(),
      wetClothing: z.boolean(),
      noBlanket: z.boolean(),
      intoxicated: z.boolean(),
      pregnant: z.boolean(),
      wheelchair: z.boolean(),
    })
    .partial(),
});

const TOOL_SCHEMA = {
  type: 'object',
  required: ['category', 'groupSize', 'flags', 'landmark'],
  properties: {
    category: { type: 'string', enum: ['men', 'women', 'family'], description: 'family if any child or group travelling together' },
    groupSize: { type: 'integer', minimum: 1, maximum: 12 },
    approxAge: { type: ['integer', 'null'], description: 'age of the main person if stated or clearly implied' },
    landmark: { type: 'string', description: 'place/landmark mentioned, verbatim, else empty' },
    flags: {
      type: 'object',
      properties: Object.fromEntries(Object.keys(EMPTY_FLAGS).map((k) => [k, { type: 'boolean' }])),
    },
  },
};

const SYSTEM = `You convert short street-outreach field reports from Delhi (English, Hindi in Devanagari or Roman script, or Hinglish) into structured intake for a night-shelter dispatcher.
Only mark a flag true if the report states or clearly implies it. Respect negation: "nashe mein nahi hai" means NOT intoxicated; "kambal hai" or "kambal nahi chahiye" means the person HAS a blanket.
Never invent details. Call the record_intake tool exactly once.`;

let client: BedrockRuntimeClient | null = null;

export type ConverseFn = (input: { modelId: string; text: string }) => Promise<unknown>;

export interface ParseOptions {
  /** Returns false when the hourly Bedrock budget is used up (cost guard on a public endpoint). */
  guard?: () => Promise<boolean>;
  /** Injected in tests; defaults to the real Bedrock Converse call. */
  converse?: ConverseFn;
}

const realConverse =
  (region: string): ConverseFn =>
  async ({ modelId, text }) => {
    client ??= new BedrockRuntimeClient({ region, maxAttempts: 2 });
    const res = await client.send(
      new ConverseCommand({
        modelId,
        system: [{ text: SYSTEM }],
        messages: [{ role: 'user', content: [{ text: `Field report: """${text}"""` }] }],
        inferenceConfig: { maxTokens: 400, temperature: 0 },
        toolConfig: {
          tools: [{ toolSpec: { name: 'record_intake', description: 'Record structured intake', inputSchema: { json: TOOL_SCHEMA } } }],
          toolChoice: { tool: { name: 'record_intake' } },
        },
      }),
      { abortSignal: AbortSignal.timeout(6000) },
    );
    return res.output?.message?.content?.find((c) => c.toolUse)?.toolUse?.input;
  };

const yesNo = (b: boolean) => (b ? 'yes' : 'no');

/**
 * Bedrock (Nova Lite via Converse + forced tool use) is the primary reader of messy field reports, validated
 * with zod. The deterministic rules parser runs alongside it:
 *  - as the fallback when Bedrock is not configured, over its hourly budget, slow, failing or returns junk
 *    (and the fallback reason is returned, never silent);
 *  - as a second opinion: where the two disagree (typically negation, e.g. "nashe mein nahi hai", which keyword
 *    rules can't read), Bedrock's reading is used and the disagreement is shown so a human checks it.
 */
export async function parseFieldReport(text: string, modelId: string | null, region: string, opts: ParseOptions = {}): Promise<ParsedIntake> {
  const rules = parseFieldReportRules(text);
  if (!modelId) return rules;
  if (opts.guard && !(await opts.guard())) {
    metric('BedrockIntakeFallback', 1, 'Count', { Reason: 'HourlyQuotaReached' });
    return { ...rules, fallbackReason: 'HourlyQuotaReached' };
  }
  const t0 = Date.now();
  try {
    const parsed = bedrockOutput.parse(await (opts.converse ?? realConverse(region))({ modelId, text }));
    metric('BedrockIntakeLatency', Date.now() - t0, 'Milliseconds');
    const flags = { ...EMPTY_FLAGS, ...parsed.flags };
    const disagreements: { field: string; rules: string; bedrock: string }[] = [];
    for (const k of Object.keys(flags) as (keyof typeof flags)[]) {
      if (flags[k] !== rules.flags[k]) disagreements.push({ field: k, rules: yesNo(rules.flags[k]), bedrock: yesNo(flags[k]) });
    }
    if (parsed.category !== rules.category) disagreements.push({ field: 'category', rules: rules.category, bedrock: parsed.category });
    if (disagreements.length) metric('IntakeDisagreements', disagreements.length);
    return {
      category: parsed.category,
      groupSize: parsed.groupSize,
      approxAge: parsed.approxAge ?? rules.approxAge,
      flags,
      landmark: parsed.landmark || rules.landmark,
      evidence: [...rules.evidence, 'Bedrock structured extraction'],
      parser: 'bedrock',
      disagreements,
      modelId,
    };
  } catch (e) {
    const reason = (e as { name?: string })?.name && (e as { name: string }).name !== 'Error' && (e as { name: string }).name !== 'ZodError'
      ? (e as { name: string }).name
      : 'InvalidModelOutput';
    metric('BedrockIntakeFallback', 1, 'Count', { Reason: reason });
    log('warn', 'bedrock intake failed, using rules', { error: String(e), reason, modelId });
    return { ...rules, fallbackReason: reason };
  }
}
