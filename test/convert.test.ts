import { describe, expect, it } from 'vitest';
import type vscode from 'vscode';
import mock from './vscode-mock';
import { convertMessages } from '../src/provider/convert';
import { ReasoningCache } from '../src/provider/cache';
import { VISION_IMAGE_MAX_RAW_BYTES } from '../src/consts';
import type { OpenAIContentPart } from '../src/types';

const {
  LanguageModelTextPart,
  LanguageModelDataPart,
  LanguageModelToolCallPart,
  LanguageModelToolResultPart,
  LanguageModelChatMessageRole,
} = mock;

type HostMessage = vscode.LanguageModelChatRequestMessage;

function userMessage(content: unknown[]): HostMessage {
  return { role: LanguageModelChatMessageRole.User, content } as unknown as HostMessage;
}

function assistantMessage(content: unknown[]): HostMessage {
  return { role: LanguageModelChatMessageRole.Assistant, content } as unknown as HostMessage;
}

const PNG_BYTES = new Uint8Array([1, 2, 3]);
const PNG_DATA_URL = `data:image/png;base64,${Buffer.from(PNG_BYTES).toString('base64')}`;

describe('convertMessages native vision', () => {
  it('turns user-message images into image_url content parts, preserving order', () => {
    const result = convertMessages(
      [
        userMessage([
          new LanguageModelDataPart(PNG_BYTES, 'image/png'),
          new LanguageModelTextPart('what is in this screenshot?'),
        ]),
      ],
      false,
      new ReasoningCache(),
      true,
    );

    expect(result).toHaveLength(1);
    const content = result[0]!.content as OpenAIContentPart[];
    expect(Array.isArray(content)).toBe(true);
    expect(content).toEqual([
      { type: 'image_url', image_url: { url: PNG_DATA_URL } },
      { type: 'text', text: 'what is in this screenshot?' },
    ]);
  });

  it('emits an image-only user message when no text accompanies the image', () => {
    const result = convertMessages(
      [userMessage([new LanguageModelDataPart(PNG_BYTES, 'image/webp')])],
      false,
      new ReasoningCache(),
      true,
    );

    expect(result).toHaveLength(1);
    expect(result[0]!.content).toEqual([
      {
        type: 'image_url',
        image_url: { url: `data:image/webp;base64,${Buffer.from(PNG_BYTES).toString('base64')}` },
      },
    ]);
  });

  it('drops images outside user messages — the API 400s on them', () => {
    const result = convertMessages(
      [
        assistantMessage([
          new LanguageModelTextPart('earlier answer'),
          new LanguageModelDataPart(PNG_BYTES, 'image/png'),
        ]),
        userMessage([new LanguageModelTextPart('follow-up')]),
      ],
      false,
      new ReasoningCache(),
      true,
    );

    expect(result).toEqual([
      { role: 'assistant', content: 'earlier answer' },
      { role: 'user', content: 'follow-up' },
    ]);
  });

  it('drops an image that would exceed the per-image encoded size cap', () => {
    const oversize = new Uint8Array(VISION_IMAGE_MAX_RAW_BYTES + 1);
    const result = convertMessages(
      [
        userMessage([
          new LanguageModelDataPart(oversize, 'image/png'),
          new LanguageModelTextPart('huge attachment'),
        ]),
      ],
      false,
      new ReasoningCache(),
      true,
    );

    expect(result).toEqual([{ role: 'user', content: 'huge attachment' }]);
  });

  it('drops image formats DeepSeek cannot decode, attached or returned by a tool', () => {
    const result = convertMessages(
      [
        userMessage([
          new LanguageModelDataPart(PNG_BYTES, 'image/bmp'),
          new LanguageModelTextPart('what is this?'),
        ]),
        assistantMessage([new LanguageModelToolCallPart('call_1', 'screenshot', {})]),
        userMessage([
          new LanguageModelToolResultPart('call_1', [
            new LanguageModelDataPart(PNG_BYTES, 'image/svg+xml'),
          ]),
        ]),
      ],
      false,
      new ReasoningCache(),
      true,
    );

    expect(JSON.stringify(result)).not.toContain('image_url');
    expect(result[0]).toEqual({ role: 'user', content: 'what is this?' });
    expect(result.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'call_1' });
    expect(result.at(-1)?.content).toContain('image/svg+xml data omitted');
  });

  it('leaves non-image data parts (e.g. cache_control sentinels) alone', () => {
    const result = convertMessages(
      [
        userMessage([
          new LanguageModelTextPart('hello'),
          new LanguageModelDataPart(new Uint8Array([0]), 'cache_control'),
        ]),
      ],
      false,
      new ReasoningCache(),
      true,
    );

    expect(result).toEqual([{ role: 'user', content: 'hello' }]);
  });

  it('ignores image parts entirely when native vision is off (proxy path)', () => {
    const result = convertMessages(
      [
        userMessage([
          new LanguageModelDataPart(PNG_BYTES, 'image/png'),
          new LanguageModelTextPart('described elsewhere'),
        ]),
      ],
      false,
      new ReasoningCache(),
    );

    expect(result).toEqual([{ role: 'user', content: 'described elsewhere' }]);
  });
});

describe('convertMessages tool-result images', () => {
  function toolCallTurn(): HostMessage[] {
    return [
      assistantMessage([new LanguageModelToolCallPart('call_1', 'viewImage', { path: 'x.png' })]),
    ];
  }

  it('hoists a tool-result image into the user message that follows the tool message', () => {
    const result = convertMessages(
      [
        ...toolCallTurn(),
        userMessage([
          new LanguageModelToolResultPart('call_1', [
            new LanguageModelTextPart('Image x.png (image/png):'),
            new LanguageModelDataPart(PNG_BYTES, 'image/png'),
          ]),
          new LanguageModelTextPart('continue'),
        ]),
      ],
      false,
      new ReasoningCache(),
      true,
    );

    expect(result).toHaveLength(3);
    expect(result[1]).toEqual({
      role: 'tool',
      tool_call_id: 'call_1',
      content: 'Image x.png (image/png):',
    });
    expect(result[2]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: '[Image returned by tool call call_1]' },
        { type: 'image_url', image_url: { url: PNG_DATA_URL } },
        { type: 'text', text: 'continue' },
      ],
    });
  });

  it('notes the attachment in an image-only tool result so the tool message is not empty', () => {
    const result = convertMessages(
      [
        ...toolCallTurn(),
        userMessage([
          new LanguageModelToolResultPart('call_1', [
            new LanguageModelDataPart(PNG_BYTES, 'image/png'),
          ]),
        ]),
      ],
      false,
      new ReasoningCache(),
      true,
    );

    expect(result[1]!.content).toContain('attached in the user message that follows');
    expect(result[2]!.role).toBe('user');
    expect(result[2]!.content).toEqual([
      { type: 'text', text: '[Image returned by tool call call_1]' },
      { type: 'image_url', image_url: { url: PNG_DATA_URL } },
    ]);
  });

  it('drops an oversized tool-result image instead of hoisting it', () => {
    const oversize = new Uint8Array(VISION_IMAGE_MAX_RAW_BYTES + 1);
    const result = convertMessages(
      [
        ...toolCallTurn(),
        userMessage([
          new LanguageModelToolResultPart('call_1', [
            new LanguageModelTextPart('tool text'),
            new LanguageModelDataPart(oversize, 'image/png'),
          ]),
        ]),
      ],
      false,
      new ReasoningCache(),
      true,
    );

    expect(result).toHaveLength(2);
    expect(result[1]).toEqual({ role: 'tool', tool_call_id: 'call_1', content: 'tool text' });
  });

  it('holds a hoisted image until every parallel tool call is answered', () => {
    // Live-API regression: with parallel tool calls the host feeds results
    // back across several messages. Emitting the hoisted-image user message
    // after the first result splits the tool block and DeepSeek 400s with
    // "insufficient tool messages following tool_calls message".
    const result = convertMessages(
      [
        assistantMessage([
          new LanguageModelToolCallPart('call_1', 'viewImage', { path: 'x.png' }),
          new LanguageModelToolCallPart('call_2', 'other', {}),
        ]),
        userMessage([
          new LanguageModelToolResultPart('call_1', [
            new LanguageModelDataPart(PNG_BYTES, 'image/png'),
          ]),
        ]),
        userMessage([
          new LanguageModelToolResultPart('call_2', [new LanguageModelTextPart('result 2')]),
          new LanguageModelTextPart('go on'),
        ]),
      ],
      false,
      new ReasoningCache(),
      true,
    );

    expect(result.map((m) => m.role)).toEqual(['assistant', 'tool', 'tool', 'user']);
    expect(result[3]!.content).toEqual([
      { type: 'text', text: '[Image returned by tool call call_1]' },
      { type: 'image_url', image_url: { url: PNG_DATA_URL } },
      { type: 'text', text: 'go on' },
    ]);
  });

  it('emits a trailing user message for a hoisted image when the closing result has no text', () => {
    const result = convertMessages(
      [
        assistantMessage([
          new LanguageModelToolCallPart('call_1', 'viewImage', { path: 'x.png' }),
          new LanguageModelToolCallPart('call_2', 'other', {}),
        ]),
        userMessage([
          new LanguageModelToolResultPart('call_1', [
            new LanguageModelDataPart(PNG_BYTES, 'image/png'),
          ]),
        ]),
        userMessage([
          new LanguageModelToolResultPart('call_2', [new LanguageModelTextPart('result 2')]),
        ]),
      ],
      false,
      new ReasoningCache(),
      true,
    );

    expect(result.map((m) => m.role)).toEqual(['assistant', 'tool', 'tool', 'user']);
    expect(result[3]!.content).toEqual([
      { type: 'text', text: '[Image returned by tool call call_1]' },
      { type: 'image_url', image_url: { url: PNG_DATA_URL } },
    ]);
  });

  it('drops a hoisted image when the history ends mid-tool-loop, keeping the request valid', () => {
    const result = convertMessages(
      [
        assistantMessage([
          new LanguageModelToolCallPart('call_1', 'viewImage', { path: 'x.png' }),
          new LanguageModelToolCallPart('call_2', 'other', {}),
        ]),
        userMessage([
          new LanguageModelToolResultPart('call_1', [
            new LanguageModelDataPart(PNG_BYTES, 'image/png'),
          ]),
        ]),
      ],
      false,
      new ReasoningCache(),
      true,
    );

    // call_2 is still open — a trailing user message would 400 the request.
    expect(result.map((m) => m.role)).toEqual(['assistant', 'tool']);
  });

  it('does not hoist an image from an orphan tool result', () => {
    const result = convertMessages(
      [
        userMessage([
          new LanguageModelToolResultPart('call_unknown', [
            new LanguageModelDataPart(PNG_BYTES, 'image/png'),
          ]),
        ]),
      ],
      false,
      new ReasoningCache(),
      true,
    );

    expect(result).toEqual([]);
  });

  it('collapses a tool-result image to a placeholder on the proxy path, never raw bytes', () => {
    // resolve.ts normally describes these before convert runs; if one slips
    // through (no describer), the fallback must not JSON-dump the byte array.
    const result = convertMessages(
      [
        ...toolCallTurn(),
        userMessage([
          new LanguageModelToolResultPart('call_1', [
            new LanguageModelDataPart(PNG_BYTES, 'image/png'),
          ]),
        ]),
      ],
      false,
      new ReasoningCache(),
    );

    expect(result).toHaveLength(2);
    expect(result[1]!.content).toBe(
      '[image/png data omitted — this model variant cannot ingest it here]',
    );
  });
});
