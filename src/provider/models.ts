import vscode from 'vscode';
import { getReasoningEffort, type ReasoningEffort } from '../config';
import { MAX_TOOLS_PER_REQUEST, MODELS } from '../consts';
import { PEAK_WINDOW_DESCRIPTION, priceHint } from '../pricing';

export type ModelConfigurationOptions = vscode.ProvideLanguageModelChatResponseOptions & {
  readonly modelConfiguration?: Record<string, unknown>;
  readonly configuration?: Record<string, unknown>;
};

type ThinkingEffortConfigurationSchema = ReturnType<typeof buildThinkingEffortSchema>;

type RuntimeLanguageModelChatCapabilities = vscode.LanguageModelChatCapabilities & {
  editTools?: readonly string[];
};

type RuntimeLanguageModelChatInformation = vscode.LanguageModelChatInformation & {
  isUserSelectable: boolean;
  statusIcon?: vscode.ThemeIcon;
  detail?: string;
  category?: { label: string; order: number };
  configurationSchema?: ThinkingEffortConfigurationSchema;
  capabilities: RuntimeLanguageModelChatCapabilities;
};

const API_KEY_REQUIRED_DETAIL = vscode.l10n.t(
  'No API key configured. Use "DeepSeek Pilot: Manage Provider" or "DeepSeek Pilot: Set API Key".',
);

export function toChatInfo(
  model: (typeof MODELS)[number],
  hasKey: boolean,
): vscode.LanguageModelChatInformation {
  // Priced at display time, not module load: DeepSeek's peak and off-peak rates
  // differ by 2x, and the host re-queries this per picker open, so quoting the
  // rate in force now (with its tier named) beats a number that silently goes
  // stale when the window rolls over.
  const now = new Date();
  const rate = priceHint(model.family, now);

  const tooltip = hasKey
    ? vscode.l10n.t(
        '{0}\n\nContext: {1} in / {2} out\nRate: {3} (peak {4}; off-peak is half price)',
        vscode.l10n.t(model.description),
        formatTokens(model.maxInputTokens),
        formatTokens(model.maxOutputTokens),
        rate,
        PEAK_WINDOW_DESCRIPTION,
      )
    : API_KEY_REQUIRED_DETAIL;

  const statusIcon = !hasKey
    ? new vscode.ThemeIcon('warning')
    : model.nativeVision
      ? new vscode.ThemeIcon('eye')
      : model.thinking
        ? new vscode.ThemeIcon('lightbulb-sparkle')
        : new vscode.ThemeIcon('rocket');

  const info: RuntimeLanguageModelChatInformation = {
    id: model.id,
    name: model.name,
    family: model.family,
    version: model.version,
    detail: hasKey ? `${model.detailPrefix} · ${rate}` : API_KEY_REQUIRED_DETAIL,
    tooltip,
    maxInputTokens: model.maxInputTokens,
    maxOutputTokens: model.maxOutputTokens,
    isUserSelectable: true,
    statusIcon,
    // Group the four variants under one collapsible row in the model picker.
    category: { label: 'DeepSeek', order: 50 },
    capabilities: {
      imageInput: true,
      // Tell the host the explicit per-request tool cap so it can truncate
      // long tool lists upstream instead of letting our request.ts throw.
      toolCalling: MAX_TOOLS_PER_REQUEST,
    },
    // The host's non-public cost fields stay unset on purpose. `inputCost` /
    // `outputCost` / `cacheCost` are numbers in Copilot AI credits, so a dollar
    // string in them renders as "Unknown", and either those or the `pricing`
    // label makes the host hide the tooltip, which already carries the rate.
    ...(model.thinking ? { configurationSchema: buildThinkingEffortSchema() } : {}),
  };

  return info;
}

export function getConfiguredThinkingEffort(options: ModelConfigurationOptions): ReasoningEffort {
  const configuredEffort =
    options.modelConfiguration?.reasoningEffort ?? options.configuration?.reasoningEffort;

  // DeepSeek V4 accepts `low` | `high` | `max` (API default `high`). `medium`
  // and `xhigh` belong to other vendors' taxonomies (OpenAI, Anthropic) and are
  // not DeepSeek values, so they map to the nearest real level instead of being
  // passed through — `xhigh` → `max` matches the mapping DeepSeek publishes for
  // its own Oh My Pi integration.
  if (configuredEffort === 'max' || configuredEffort === 'xhigh') return 'max';
  if (configuredEffort === 'high' || configuredEffort === 'medium') return 'high';
  if (configuredEffort === 'low') return 'low';
  return getReasoningEffort();
}

function buildThinkingEffortSchema() {
  return {
    properties: {
      reasoningEffort: {
        type: 'string',
        title: vscode.l10n.t('Thinking Effort'),
        enum: ['low', 'high', 'max'],
        enumItemLabels: ['Low', 'High', 'Max'],
        enumDescriptions: [
          vscode.l10n.t('Lightest reasoning; fastest and cheapest.'),
          vscode.l10n.t('Shorter reasoning chains; the DeepSeek default.'),
          vscode.l10n.t('Maximum reasoning depth; slower and uses more tokens.'),
        ],
        default: 'max',
        group: 'navigation',
      },
    },
  } as const;
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(0)}K`;
  return `${n}`;
}
